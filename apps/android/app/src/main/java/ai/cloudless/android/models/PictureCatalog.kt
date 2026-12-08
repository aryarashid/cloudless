package ai.cloudless.android.models

import java.io.File

/** Whether this phone can make pictures, and with which model. */
sealed interface PictureSupport {
    data class Available(val model: MobileModelDefinition) : PictureSupport
    data class Unavailable(val reason: String) : PictureSupport
}

/**
 * The picture model a phone can run. The app picks it by itself from the phone's memory and
 * processor; nobody has to choose. It is downloaded the first time someone asks for a picture.
 */
object PictureCatalog {
    /**
     * SDXS-512 DreamShaper, a one-step picture model: one pass of the image model, then a small
     * decoder. On the Android emulator on an Apple M-series Mac it drew a 512 × 512 picture in 6
     * seconds; a phone's processor takes a few times longer. The file is a Q8_0 GGUF re-pack by
     * `concedo` of `akleine/sdxs-512`, which converts `IDKiro/sdxs-512-dreamshaper`.
     *
     * It reuses the chat model shape so the downloader, its checks and Settings storage work for
     * it unchanged. It is not in [MobileCatalog.all], so it is never offered as a chat model.
     */
    val pocketStudio = MobileModelDefinition(
        id = "sdxs-512",
        displayName = "Pocket Studio",
        shortName = "Pocket Studio",
        family = "SDXS",
        role = ModelRole.FAST,
        tagline = "Pictures in seconds, made on this phone.",
        description = "SDXS-512 DreamShaper, a one-step picture model that draws 512 × 512 pictures.",
        parameterLabel = "SDXS 512",
        quantization = "Q8_0",
        minRamGB = 6,
        recommendedRamGB = 8,
        sizeBytes = 682_847_200L,
        contextLength = 0,
        hfRepo = "concedo/sdxs-512-tinySDdistilled-GGUF",
        hfFile = "sdxs-512-tinySDdistilled_Q8_0.gguf",
        hfRevision = "3144d898d61492f8382ffcabec055733fc5b2a0e",
        sha256 = "409ab23582ee074c6b9d5395784fc0741b0599fb9d138686c69087c71678eb6a"
    )

    const val LICENSE_NAME = "CreativeML OpenRAIL++-M"
    const val LICENSE_URL =
        "https://huggingface.co/IDKiro/sdxs-512-dreamshaper/blob/76f720262bb051da75666b22c902a78c8e16c763/README.md"

    /** The engine is built for ARMv8.2 with dot product and half floats; see build-sd-android.sh. */
    private val REQUIRED_CPU_FEATURES = setOf("asimddp", "fphp", "asimdhp")

    fun support(ramGB: Int, cpuFeatures: Set<String>, engineInstalled: Boolean): PictureSupport {
        val model = pocketStudio
        return when {
            !engineInstalled -> PictureSupport.Unavailable(
                "This copy of Cloudless was built without its picture engine, so it can't make pictures."
            )
            ramGB < model.minRamGB -> PictureSupport.Unavailable(
                "Making pictures needs a phone with ${model.minRamGB} GB of memory or more, and this one has $ramGB GB. Cloudless on a Mac or PC can make them."
            )
            !cpuFeatures.containsAll(REQUIRED_CPU_FEATURES) -> PictureSupport.Unavailable(
                "This phone's processor is too old for the picture engine, so it can't make pictures. Cloudless on a Mac or PC can make them."
            )
            else -> PictureSupport.Available(model)
        }
    }

    /** The processor features Linux lists for this phone, from the first "Features" line. */
    fun readCpuFeatures(cpuinfo: File = File("/proc/cpuinfo")): Set<String> = runCatching {
        parseCpuFeatures(cpuinfo.readText())
    }.getOrDefault(emptySet())

    internal fun parseCpuFeatures(cpuinfo: String): Set<String> =
        cpuinfo.lineSequence()
            .firstOrNull { it.trimStart().startsWith("Features", ignoreCase = true) }
            ?.substringAfter(':')
            ?.trim()
            ?.split(Regex("\\s+"))
            ?.filter { it.isNotEmpty() }
            ?.toSet()
            ?: emptySet()

    /** The reply under a finished picture. It also tells the chat model later what was drawn. */
    fun caption(prompt: String): String = "Here's your picture: $prompt"
}
