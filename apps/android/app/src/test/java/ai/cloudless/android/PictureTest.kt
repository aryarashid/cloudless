package ai.cloudless.android

import ai.cloudless.android.engine.PicturePhase
import ai.cloudless.android.engine.pictureArguments
import ai.cloudless.android.engine.pictureEngineFailure
import ai.cloudless.android.engine.pictureEngineLinePhase
import ai.cloudless.android.engine.pictureThreads
import ai.cloudless.android.models.PictureCatalog
import ai.cloudless.android.models.PictureSupport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PictureTest {
    private val modernCpu = setOf("fp", "asimd", "asimddp", "fphp", "asimdhp", "crc32")

    @Test
    fun aCapablePhoneUsesPocketStudio() {
        val support = PictureCatalog.support(ramGB = 8, cpuFeatures = modernCpu, engineInstalled = true)
        assertTrue(support is PictureSupport.Available)
        assertEquals("sdxs-512", (support as PictureSupport.Available).model.id)
    }

    @Test
    fun eachMissingPieceGivesItsOwnReason() {
        val noEngine = PictureCatalog.support(8, modernCpu, engineInstalled = false)
        assertTrue((noEngine as PictureSupport.Unavailable).reason.contains("built without its picture engine"))

        val smallPhone = PictureCatalog.support(4, modernCpu, engineInstalled = true)
        assertTrue((smallPhone as PictureSupport.Unavailable).reason.contains("this one has 4 GB"))

        val oldCpu = PictureCatalog.support(8, setOf("fp", "asimd"), engineInstalled = true)
        assertTrue((oldCpu as PictureSupport.Unavailable).reason.contains("processor is too old"))
    }

    @Test
    fun readsTheFeaturesLineFromCpuinfo() {
        val cpuinfo = """
            processor	: 0
            BogoMIPS	: 38.40
            Features	: fp asimd evtstrm aes pmull sha1 sha2 crc32 atomics fphp asimdhp cpuid asimdrdm lrcpc dcpop asimddp
            CPU implementer	: 0x41
        """.trimIndent()
        val features = PictureCatalog.parseCpuFeatures(cpuinfo)
        assertTrue(features.containsAll(setOf("asimddp", "fphp", "asimdhp")))
        assertFalse(features.contains("Features"))
        assertTrue(PictureCatalog.parseCpuFeatures("processor : 0").isEmpty())
    }

    @Test
    fun drawsOneStepAt512WithTheRequestedThreads() {
        val args = pictureArguments("/lib/libsd_cli.so", "/m.gguf", "a beach", "/out.png", threads = 4)
        assertEquals("/lib/libsd_cli.so", args.first())
        assertEquals("a beach", args[args.indexOf("-p") + 1])
        assertEquals("1", args[args.indexOf("--steps") + 1])
        assertEquals("512", args[args.indexOf("-W") + 1])
        assertEquals("4", args[args.indexOf("-t") + 1])
        assertEquals(2, pictureThreads(2))
        assertEquals(4, pictureThreads(8))
        assertEquals(4, pictureThreads(12))
    }

    @Test
    fun followsTheEngineThroughItsPhases() {
        assertEquals(PicturePhase.DRAWING, pictureEngineLinePhase("[INFO ] stable-diffusion.cpp:2970 - sampling started"))
        assertEquals(PicturePhase.FINISHING, pictureEngineLinePhase("[INFO ] sampling completed, taking 2.1s"))
        assertNull(pictureEngineLinePhase("[INFO ] loading tensors"))
        assertTrue(pictureEngineFailure("ggml: failed to allocate buffer")!!.contains("out of memory"))
        assertNull(pictureEngineFailure("all good"))
    }

    @Test
    fun theChatModelIsToldWhetherPicturesWork() {
        assertTrue(picturePromptLine(true).contains("Never offer code"))
        assertTrue(picturePromptLine(false).contains("can't make pictures"))
        assertEquals("", picturePromptLine(null))
    }
}
