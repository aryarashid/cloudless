import type { SimulatorDevice } from "@cloudless/shared";
import { ArrowLeftIcon, RefreshCwIcon, SmartphoneIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";

import { HeaderAction } from "~/components/chat/code";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { ApiError, api, isAbortError, resolveApiUrl } from "~/lib/api";
import {
  canTap,
  createRecoveryLatch,
  deviceKey,
  deviceLabel,
  devicePoint,
  previewAddress,
  sortDevices,
} from "~/lib/preview";
import { showError } from "~/lib/toast";
import { cn, errorMessage } from "~/lib/utils";

import { EmptyPane } from "./EmptyPane";

/** How long a screen takes to settle after a touch or a new page, before it is worth a picture. */
const SETTLE_AFTER_TAP_MS = 450;
const SETTLE_AFTER_LINK_MS = 1400;

const wait = (milliseconds: number) => new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

type Busy = "starting" | "stopping";

// ─────────────────────────────── One device's screen ───────────────────────────────

function DeviceScreen({
  device,
  stopping,
  onBack,
  onShutdown,
}: {
  device: SimulatorDevice;
  stopping: boolean;
  onBack: () => void;
  onShutdown: () => void;
}) {
  const [picture, setPicture] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [link, setLink] = useState("");
  const [opening, setOpening] = useState(false);
  const [touch, setTouch] = useState<{ x: number; y: number; at: number } | null>(null);
  const inFlight = useRef(false);
  const touching = useRef(false);
  // One automatic retake after a picture fails to show, and no more until one loads or the person acts.
  const [recovery] = useState(createRecoveryLatch);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const deviceId = device.id;
  /** Takes a new picture of the screen. Resolves to whether there is a new one to show. */
  const capture = useCallback(async (): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setCapturing(true);
    try {
      const url = await api.deviceScreenshot(deviceId);
      if (!alive.current) return false;
      setPicture(url);
      setProblem(null);
      return true;
    } catch (error) {
      if (alive.current) setProblem(errorMessage(error, "The screen couldn't be captured."));
      return false;
    } finally {
      inFlight.current = false;
      if (alive.current) setCapturing(false);
    }
  }, [deviceId]);

  const GONE = "The picture of the screen is gone. Refresh to take a new one.";
  // Only the newest pictures are kept, so an old one can be gone. Take a new one, once. Every
  // picture has a new address, so the limit is on the retakes themselves: a second failure in a row
  // stops here and waits for the person to refresh.
  const pictureFailed = (url: string) => {
    // A new picture is already on its way and will take this one's place.
    if (inFlight.current) return;
    if (!recovery.tryRecover()) {
      setPicture((current) => (current === url ? null : current));
      setProblem(GONE);
      return;
    }
    void capture().then((taken) => {
      if (taken || !alive.current) return;
      // No new picture came, so the one that failed is taken down instead of being left broken.
      setPicture((current) => (current === url ? null : current));
      setProblem((current) => current ?? GONE);
    });
  };

  const refresh = () => {
    recovery.reset();
    void capture();
  };

  // The screen is shown as soon as the device is opened.
  useEffect(() => {
    void capture();
  }, [capture]);

  // The mark left by a touch fades by itself.
  useEffect(() => {
    if (!touch) return;
    const timer = window.setTimeout(() => setTouch(null), 500);
    return () => window.clearTimeout(timer);
  }, [touch]);

  const tappable = canTap(device);
  const name = deviceLabel(device);

  const tap = async (event: MouseEvent<HTMLImageElement>) => {
    if (!tappable || touching.current) return;
    const image = event.currentTarget;
    const box = image.getBoundingClientRect();
    const click = { x: event.clientX - box.left, y: event.clientY - box.top };
    const point = devicePoint(click, box, { width: image.naturalWidth, height: image.naturalHeight });
    if (!point) return;
    touching.current = true;
    recovery.reset();
    setTouch({ ...click, at: Date.now() });
    try {
      await api.tapDevice(deviceId, point.x, point.y);
      await wait(SETTLE_AFTER_TAP_MS);
      if (alive.current) await capture();
    } catch (error) {
      if (alive.current) setProblem(errorMessage(error, "That tap didn't reach the device."));
    } finally {
      touching.current = false;
    }
  };

  const openLink = async () => {
    const text = link.trim();
    if (!text || opening) return;
    recovery.reset();
    setOpening(true);
    try {
      // A bare "example.com" becomes a web address. Anything else, such as an app's own link, goes as typed.
      await api.openUrlOnDevice(deviceId, previewAddress(text) ?? text);
      if (!alive.current) return;
      setLink("");
      await wait(SETTLE_AFTER_LINK_MS);
      if (alive.current) await capture();
    } catch (error) {
      if (alive.current) setProblem(errorMessage(error, "That link couldn't be opened on the device."));
    } finally {
      if (alive.current) setOpening(false);
    }
  };

  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-1 ps-2.5 pe-2.5 pb-1.5">
        <HeaderAction iconOnly label="All devices" onClick={onBack}>
          <ArrowLeftIcon aria-hidden="true" />
        </HeaderAction>
        <p className="min-w-0 flex-1 truncate text-xs" title={device.runtime ? `${name}, ${device.runtime}` : name}>
          <span className="font-medium text-foreground">{name}</span>
          {device.runtime && <span className="ms-1.5 text-secondary-label">{device.runtime}</span>}
        </p>
        <HeaderAction label={stopping ? "Shutting down…" : "Shut down"} onClick={onShutdown}>
          {stopping ? <Spinner size="xs" /> : null}
        </HeaderAction>
        <HeaderAction iconOnly label="Refresh screen" onClick={refresh}>
          <RefreshCwIcon aria-hidden="true" className={cn(capturing && "animate-spin")} />
        </HeaderAction>
      </div>

      <div className="mx-3 mb-2 flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border bg-inset p-3 [container-type:size]">
        {picture ? (
          <div className="relative overflow-hidden rounded-[1.25rem] border shadow-surface">
            <img
              alt={`The screen of ${name}`}
              className={cn(
                "block h-auto max-h-[100cqh] w-auto max-w-[100cqw] select-none transition-opacity duration-150",
                tappable && "cursor-pointer",
                capturing && "opacity-80",
              )}
              draggable={false}
              onClick={(event) => void tap(event)}
              onError={() => pictureFailed(picture)}
              onLoad={recovery.reset}
              src={resolveApiUrl(picture)}
            />
            {touch && (
              <span
                aria-hidden="true"
                className="-translate-x-1/2 -translate-y-1/2 pointer-events-none absolute size-7 animate-fade rounded-full bg-white/45 ring-1 ring-black/15"
                key={touch.at}
                style={{ left: touch.x, top: touch.y }}
              />
            )}
          </div>
        ) : capturing ? (
          <Spinner className="text-muted-foreground" size="md" />
        ) : (
          <p className="max-w-xs text-center text-muted-foreground text-[0.8125rem]">
            {problem ?? "Refresh to see the screen."}
          </p>
        )}
      </div>

      <div className="shrink-0 px-3 pb-3">
        <form
          className="flex items-center gap-1.5 rounded-xl border bg-card py-1 ps-3 pe-1 transition-[border-color] duration-150 focus-within:border-primary/40"
          onSubmit={(event) => {
            event.preventDefault();
            void openLink();
          }}
        >
          <input
            aria-label="Link to open on this device"
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            className="min-w-0 flex-1 bg-transparent text-[0.78125rem] text-foreground outline-none placeholder:text-placeholder"
            inputMode="url"
            onChange={(event) => setLink(event.target.value)}
            placeholder="Open a link on this device"
            spellCheck={false}
            type="text"
            value={link}
          />
          <Button disabled={!link.trim() || opening} size="xs" type="submit" variant="outline">
            {opening && <Spinner size="xs" />}
            Open
          </Button>
        </form>
        <p
          aria-live="polite"
          className={cn(
            "mt-1.5 min-h-4 px-1 text-[11px] leading-4",
            problem && picture ? "text-destructive-foreground" : "text-secondary-label",
          )}
        >
          {problem && picture
            ? problem
            : tappable
              ? "Click the screen to tap it."
              : "To tap, use the Simulator window. Cloudless can show this screen but not touch it."}
        </p>
      </div>
    </>
  );
}

// ─────────────────────────────── The list ───────────────────────────────

function DeviceRow({
  device,
  busy,
  onOpen,
  onBoot,
  onShutdown,
}: {
  device: SimulatorDevice;
  busy: Busy | undefined;
  onOpen: () => void;
  onBoot: () => void;
  onShutdown: () => void;
}) {
  const running = device.state === "booted";
  const name = deviceLabel(device);
  const label = (
    <>
      <SmartphoneIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate text-[0.8125rem] text-foreground">{name}</span>
      {device.runtime && <span className="shrink-0 text-secondary-label text-xs">{device.runtime}</span>}
    </>
  );
  return (
    <li className="flex h-10 items-center gap-1.5 rounded-lg ps-1 pe-1.5 transition-colors duration-150 hover:bg-accent/60">
      {running ? (
        <button
          className="flex h-8 min-w-0 flex-1 items-center gap-2.5 rounded-md px-1.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onOpen}
          title={`Show ${name}`}
          type="button"
        >
          {label}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2.5 px-1.5">{label}</div>
      )}
      {running ? (
        <Button disabled={busy !== undefined} onClick={onShutdown} size="xs" variant="ghost">
          {busy === "stopping" && <Spinner size="xs" />}
          {busy === "stopping" ? "Shutting down…" : "Shut down"}
        </Button>
      ) : (
        <Button disabled={busy !== undefined} onClick={onBoot} size="xs" variant="outline">
          {busy === "starting" && <Spinner size="xs" />}
          {busy === "starting" ? "Starting…" : "Boot"}
        </Button>
      )}
    </li>
  );
}

/**
 * The iPhone simulators and Android emulators on this computer: start one, look at its screen, and
 * send it a link. An Android screen can be tapped from here too.
 */
export function DeviceTab() {
  // Null until the first answer arrives.
  const [devices, setDevices] = useState<SimulatorDevice[] | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [listProblem, setListProblem] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<Record<string, Busy>>({});
  const [chosen, setChosen] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async (signal?: AbortSignal): Promise<SimulatorDevice[] | null> => {
    setRefreshing(true);
    try {
      const found = sortDevices(await api.listDevices(signal));
      if (!alive.current) return null;
      setDevices(found);
      setUnavailable(false);
      setListProblem(null);
      return found;
    } catch (error) {
      if (isAbortError(error) || !alive.current) return null;
      if (error instanceof ApiError && error.status === 503) {
        setUnavailable(true);
        setDevices([]);
      } else {
        setListProblem(errorMessage(error, "The list of devices couldn't be read."));
        setDevices((current) => current ?? []);
      }
      return null;
    } finally {
      if (alive.current) setRefreshing(false);
    }
  }, []);

  // A device that is already running is what the person came for, so it opens straight away.
  useEffect(() => {
    const request = new AbortController();
    void load(request.signal).then((found) => {
      const running = found?.filter((device) => device.state === "booted") ?? [];
      if (running.length === 1 && running[0]) setChosen((current) => current ?? deviceKey(running[0]!));
    });
    return () => request.abort();
  }, [load]);

  const mark = (key: string, state: Busy | null) =>
    setBusy(({ [key]: _gone, ...rest }) => (state ? { ...rest, [key]: state } : rest));

  const boot = async (device: SimulatorDevice) => {
    const key = deviceKey(device);
    if (busy[key]) return;
    mark(key, "starting");
    try {
      await api.bootDevice(device.id);
      await load();
      if (alive.current) setChosen((current) => current ?? key);
    } catch (error) {
      showError(errorMessage(error, `${deviceLabel(device)} couldn't be started.`));
    } finally {
      if (alive.current) mark(key, null);
    }
  };

  const shutdown = async (device: SimulatorDevice) => {
    const key = deviceKey(device);
    if (busy[key]) return;
    mark(key, "stopping");
    try {
      await api.shutdownDevice(device.id);
      if (alive.current) setChosen((current) => (current === key ? null : current));
      await load();
    } catch (error) {
      showError(errorMessage(error, `${deviceLabel(device)} couldn't be shut down.`));
    } finally {
      if (alive.current) mark(key, null);
    }
  };

  if (devices === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <Spinner className="text-muted-foreground" size="md" />
      </div>
    );
  }

  const open = chosen ? devices.find((device) => deviceKey(device) === chosen && device.state === "booted") : undefined;
  if (open) {
    return (
      <DeviceScreen
        device={open}
        // A restarted emulator comes back under a new id, and its screen starts over with it.
        key={open.id}
        onBack={() => setChosen(null)}
        onShutdown={() => void shutdown(open)}
        stopping={busy[deviceKey(open)] === "stopping"}
      />
    );
  }

  if (devices.length === 0) {
    return (
      <EmptyPane
        icon={<SmartphoneIcon aria-hidden="true" />}
        title={unavailable ? "Simulators aren't available here" : listProblem ? "The devices couldn't be listed" : "No simulators yet"}
      >
        <p>
          {unavailable
            ? "This copy of Cloudless can't reach the simulators on this computer."
            : (listProblem ??
              "Install Xcode for iPhone simulators or Android Studio for Android emulators. They show up here once they exist.")}
        </p>
        {!unavailable && (
          <Button className="mt-3" disabled={refreshing} onClick={() => void load()} size="xs" variant="outline">
            {refreshing && <Spinner size="xs" />}
            Look again
          </Button>
        )}
      </EmptyPane>
    );
  }

  const running = devices.filter((device) => device.state === "booted");
  const rest = devices.filter((device) => device.state !== "booted");
  const section = (title: string, list: readonly SimulatorDevice[]) =>
    list.length > 0 && (
      <section aria-label={title}>
        <h3 className="px-2.5 pt-2 pb-1 font-medium text-[11px] text-secondary-label">{title}</h3>
        <ul>
          {list.map((device) => {
            const key = deviceKey(device);
            return (
              <DeviceRow
                busy={busy[key]}
                device={device}
                key={device.id}
                onBoot={() => void boot(device)}
                onOpen={() => setChosen(key)}
                onShutdown={() => void shutdown(device)}
              />
            );
          })}
        </ul>
      </section>
    );

  return (
    <>
      <div className="flex h-8 shrink-0 items-center gap-1 ps-4 pe-2.5 pb-1.5">
        <p
          aria-live="polite"
          className={cn("min-w-0 flex-1 truncate text-xs", listProblem ? "text-destructive-foreground" : "text-muted-foreground")}
        >
          {listProblem ?? (running.length > 0 ? `${running.length} running` : "Start a device to see its screen")}
        </p>
        <HeaderAction iconOnly label="Refresh list" onClick={() => void load()}>
          <RefreshCwIcon aria-hidden="true" className={cn(refreshing && "animate-spin")} />
        </HeaderAction>
      </div>
      <div className="scroll-quiet min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {section("Running", running)}
        {section("Available", rest)}
      </div>
    </>
  );
}
