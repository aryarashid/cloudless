// GGUF variants of supported picture pipelines, pinned to their publisher file digests.
export interface PictureVariantGroup {
  family: string;
  repo: string;
  revision: string;
  files: readonly (readonly [name: string, size: number, sha256: string])[];
}

export const pictureVariants: readonly PictureVariantGroup[] = [
  {
    family: "qwen21encoder",
    repo: "AtomicChat/Qwen-Image-2.1-Turbo-Uncensored-GGUF",
    revision: "881a778e306c44920e42536def3e52c3a3ecc7cd",
    files: [
      ["Qwen-Image-2.1-Turbo-Uncensored-AD-Q2_K.gguf", 3336289216, "e42dac4f385fc49e5812721ff930e2417fbcc9fd148c01a78c8492ebbe54dd2a"],
      ["Qwen-Image-2.1-Turbo-Uncensored-AD-Q3_K.gguf", 4184140736, "e6bd367602ef37ac08f4b0e0915d716b734c8c8c8957864cc81a50314715a3df"],
      ["Qwen-Image-2.1-Turbo-Uncensored-AD-Q4_K.gguf", 5287517120, "8123f36d2b3e562deef164dffdae33bdb1d152797ad10bb630827eaa7bce795d"],
      ["Qwen-Image-2.1-Turbo-Uncensored-AD-Q5_K.gguf", 6281292736, "ea5473082841c6a0eda38d2d42d784ca5bc6f3a2e8cf648e305ea4da6373525b"],
      ["Qwen-Image-2.1-Turbo-Uncensored-AD-Q6_K.gguf", 7490550720, "f30f66b0fa833d3ce95c522271fc96182cc2c72a1e577d9b3444633b201b334d"],
      ["Qwen-Image-2.1-Turbo-Uncensored-BF16.gguf", 16388045536, "af8502723461ba196d3b486c93b198e4163ce20c39a64916cce52f14bf5cafe3"],
      ["Qwen-Image-2.1-Turbo-Uncensored-Q8_0.gguf", 8709520096, "f8f9f6276b726db5291f4a5343089612cb5fd08aa81e8f0791dc66d2c03d07ca"],
    ],
  },
  {
    family: "qwen21",
    repo: "AtomicChat/Qwen-Image-2.1-Turbo-GGUF",
    revision: "cbcb9ff83b17e1eeef693479a8d34cea355a0ee4",
    files: [
      ["Qwen-Image-2.1-Turbo-AD-Q2_K.gguf", 2553333472, "8ab2888f605030a894c6238d978f51427bfde6732f4a112c71cff0439e265d04"],
      ["Qwen-Image-2.1-Turbo-AD-Q3_K.gguf", 3599812320, "544bef750b2c4b058fe5f646b459602d6e468a914afc106fa1fc9dff00169d9f"],
      ["Qwen-Image-2.1-Turbo-AD-Q4_K.gguf", 4201694944, "4bb73c53cbe284bbd6d69b9fdc59539c531f0389dd2aa567663d777f8130bc59"],
      ["Qwen-Image-2.1-Turbo-AD-Q5_K.gguf", 5399168736, "c56db41508c4c3c0d5782e40e4f153c38a1154ac9466c1c5c50a6e4bd09f6a69"],
      ["Qwen-Image-2.1-Turbo-AD-Q6_K.gguf", 6711985888, "aa98b85820544771506b94aa75368a97a457e0d5b569d1a602bde6c64f5a9cfd"],
      ["Qwen-Image-2.1-Turbo-BF16.gguf", 14230275808, "9849f4f5606e7130dafa8ca4fe6d773d91d83b0eed983f6245de3195c9105949"],
      ["Qwen-Image-2.1-Turbo-Q8_0.gguf", 7591577312, "8d74ae0be534df394ea2d29f04b77f879318c9e0df20a3e208e6bedbf89b4159"],
    ],
  },
  {
    family: "z-image-turbo",
    repo: "leejet/Z-Image-Turbo-GGUF",
    revision: "c61c0e422dc8b541b7548cf33a4ef8302b0f8085",
    files: [
      ["z_image_turbo-Q2_K.gguf", 2592442304, "a9cf1b0368e24c2f9d542d2951c01f6f7fc85ed8c9ed39b5b37b15375508d58a"],
      ["z_image_turbo-Q3_K.gguf", 3143559104, "4b44bdaa7814f20d7cf144e3939bd93aa32f50660204dd0c2aea5c5376232980"],
      ["z_image_turbo-Q4_0.gguf", 3683370944, "2bc57986874c84f7ec6d02d9d7070a53b0029954a0e38a6e1342eb91095572f5"],
      ["z_image_turbo-Q4_K.gguf", 3864250304, "14b375ab4f226bc5378f68f37e899ef3c2242b8541e61e2bc1aff40976086fbd"],
      ["z_image_turbo-Q5_0.gguf", 4542547904, "12b4a5c064cf8a0fa45d665c5b399d43effbcbeb37748d028d0d0d0fc34c2255"],
      ["z_image_turbo-Q6_K.gguf", 5263239104, "319f627beac8059b7546f36a7b4d5097b7f4ee6a1fc37585d0f75ca1d12d01af"],
      ["z_image_turbo-Q8_0.gguf", 6577440704, "df1c5baa86d1398c979495a6072dbcee79444fdb884a2445582ba0769c44e9a1"],
    ],
  },
  {
    family: "flux2-klein",
    repo: "leejet/FLUX.2-klein-4B-GGUF",
    revision: "3b1f5a9dc3abb32238b053aeb3d823c30afdacbd",
    files: [
      ["flux-2-klein-4b-Q4_0.gguf", 2460378560, "d1023499ef3f2f82ff7c50e6778495195c1b6cc34835741778868428111f9ff4"],
      ["flux-2-klein-4b-Q8_0.gguf", 4300629440, "0bba6951258ec8f92d51114a8fa13e66828297bfff58a738f52729b3ef66fa28"],
    ],
  },
  {
    family: "ernie-image-turbo",
    repo: "unsloth/ERNIE-Image-Turbo-GGUF",
    revision: "a38270280633a5d318a9f51c18ef95eefb07c423",
    files: [
      ["ernie-image-turbo-BF16.gguf", 16067707584, "96c9d5ffae455b461fbce4b0d8dcdd348ca9d3613da6c81d8e2dc212d8322b6d"],
      ["ernie-image-turbo-F16.gguf", 16067707584, "6f81c8b1e11131ca80d8dc64f06d479f2e1457a37b11389c479b8385fb07d5ce"],
      ["ernie-image-turbo-Q2_K.gguf", 3178545856, "c1b7ef8e7977972948b1cdbe79516d89ced4fc8c0acbedb16ecaa41008806bc3"],
      ["ernie-image-turbo-Q3_K_M.gguf", 3909632704, "3c1813fc1e0e904cc342e7b6791d0165e6dbb6aac30ad2924747b198bc435857"],
      ["ernie-image-turbo-Q3_K_S.gguf", 3834135232, "4e4d8b97c3a61794531a7db8a6a0f3eb9c3a8aa36369132faf9f832d052ff9ef"],
      ["ernie-image-turbo-Q4_0.gguf", 4762747584, "b348c3727bc9f105d74026f42c9015d37bec3c9921b86015de853912dd34cd76"],
      ["ernie-image-turbo-Q4_1.gguf", 5254267584, "f7646070625ccb82b8074329191e8f0d1d0eaee3d61a7efe5aa0a635a87946be"],
      ["ernie-image-turbo-Q4_K_M.gguf", 5019124416, "ed3e035b631da47b0469b314dcce0afc3618fc9386f1af3d3e28710181e21d93"],
      ["ernie-image-turbo-Q4_K_S.gguf", 4875993792, "7fdb708103c5b8de72bdf561f26dfb29b0e73e47c6655fb17a19d2b6a6505b10"],
      ["ernie-image-turbo-Q5_0.gguf", 5745787584, "9e22ca4c4abbafd824e1d9a09340dc6cb86bcb413894cca64e00dae2d347c299"],
      ["ernie-image-turbo-Q5_1.gguf", 6237307584, "47fca5b59419520b8622f5157d6a03f6cbb33513106c84663e2a263526219ddb"],
      ["ernie-image-turbo-Q5_K_M.gguf", 5932958400, "f67db36139bd44bf6fb6d1f13366d6d7e8a0527f24c2bb9320aea8f22e1f2c37"],
      ["ernie-image-turbo-Q5_K_S.gguf", 5861655232, "5c3c7565dff08aa197d243c290de20d8c526a18f772ed0e4ef2ee674eee6857e"],
      ["ernie-image-turbo-Q6_K.gguf", 6790267584, "ce2986e3ae22296efce52514bc01401138742bc3594ab16ad269a3b4d92ab4f7"],
      ["ernie-image-turbo-Q8_0.gguf", 8694907584, "c90af9c9a2cf6f7d0404c3fb17e84391c59b240362284f702168f8d71cfeba5d"],
      ["ernie-image-turbo-UD-Q2_K.gguf", 3979002560, "2adc5e1d9346f6b2972bf921225a61be8a074a7ea8c349538e8ed67e7d13bf56"],
      ["ernie-image-turbo-UD-Q3_K_M.gguf", 4799218368, "9b57413e3f7690b25aeaa4b70cc4f5ed37a1033c194d52b729670550707a022e"],
      ["ernie-image-turbo-UD-Q4_K_M.gguf", 5778817728, "b55c6a0104d7635097665527267bbd934d5fa43c00722ef6c42dd1e6470d64c4"],
      ["ernie-image-turbo-UD-Q5_K_M.gguf", 6736560832, "e32fdeb281febe4741605788ce8e2b71d073e0602aecfa5c7d58157b83e9c03e"],
    ],
  },
  {
    family: "qwen-image",
    repo: "unsloth/Qwen-Image-2512-GGUF",
    revision: "899597deea5b6e8593a021684b4571e06b59ebea",
    files: [
      ["qwen-image-2512-BF16.gguf", 40872114720, "dbcda31b4852c4e31d374b51f5e29d87fb9b31136c537010282d50f0ca2436b9"],
      ["qwen-image-2512-F16.gguf", 40872114720, "85332cf75da21e3fe96065fedac20ae61336160ba11ce77190f442daf8874df6"],
      ["qwen-image-2512-Q2_K.gguf", 7737166368, "2d50776a528ad3e29e01441f36fe97467652b09f2c3ddb5c342cee678ab55f34"],
      ["qwen-image-2512-Q3_K_M.gguf", 9012955680, "3c9d3d83e0cd5729ef10e75cf1be9168d3565f855881b8697e07eeaf55d4f2d2"],
      ["qwen-image-2512-Q3_K_S.gguf", 9279482400, "f75867eab8f683248ad539bab0c9c931fe9deed66f8caf11f001bff15675e26e"],
      ["qwen-image-2512-Q4_0.gguf", 11852773920, "7835880e53ef12f335396917799e3e97eb4f0d6fcc29424e6847173c7c67cdcd"],
      ["qwen-image-2512-Q4_1.gguf", 12843678240, "c7c6e609f81d0014a4fce66d63189101034583c1323c4855ebe9f76e56a70e65"],
      ["qwen-image-2512-Q4_K_M.gguf", 13299575328, "134aa66a4cb27b46e7528486a37d87736a03e48cea6ba88e5de2068543ec6bcc"],
      ["qwen-image-2512-Q4_K_S.gguf", 12322974240, "d0599c73ce5ac83458497d3758596e6d7ca2a83203fea034de2b65e52dfd8d33"],
      ["qwen-image-2512-Q5_0.gguf", 14400813600, "688cf477f2c0b0d8164242df5f309b9ffa2477ca4ea2386e1c0b9d2b423fe13e"],
      ["qwen-image-2512-Q5_1.gguf", 15391717920, "3e252432cd7ea8cb421503cd2aeb449b36407b6b1e336cd9b00f3e6726077a47"],
      ["qwen-image-2512-Q5_K_M.gguf", 15395441184, "2accd8aee680ae760bad9db5bf45a54ab336910a4716c77de515c24525b2213f"],
      ["qwen-image-2512-Q5_K_S.gguf", 14298184224, "11404689c287be4f497704e177c6a2d3dc94cf7bf3ce79c6358877c0011d4355"],
      ["qwen-image-2512-Q6_K.gguf", 17948936736, "05f541bf5c61590fe59cc0e9d9dfa7f75fa8042ab1ff47f22323f782e056d3d9"],
      ["qwen-image-2512-Q8_0.gguf", 22354590240, "be8144b3c6983dec6c6c3fe8c383d41ce92ed0bf40f288ebb8fd403d02cdab76"],
    ],
  },
];
