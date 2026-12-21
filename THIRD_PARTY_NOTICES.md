# Third-party notices

Cloudless is MIT licensed (see `LICENSE`). It does not ship any model. When you
install a model, Cloudless downloads it from the publisher's Hugging Face
repository to your computer, and the model keeps its publisher's licence.

This file lists those licences as each publisher stated them on 2026-12-07. It
is a reading of the publishers' pages, not legal advice. The same list lives in
the model catalog, and a test keeps the two in step.

## Chat models

| Model | Publisher | Licence | Stated at |
| --- | --- | --- | --- |
| Qwen 3.5 0.8B, 2B, 4B, 9B, 35B A3B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen |
| Qwen 3.8 27B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3.8-27B |
| Qwen 4 35B A3B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen4-35B-A3B |
| Qwen3 Coder 30B A3B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct |
| Qwen3 Coder Next 80B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3-Coder-Next |
| Gemma 4 E2B, E4B, 12B, 26B A4B, 31B | Google | Apache 2.0 | https://ai.google.dev/gemma/docs/gemma_4_license |
| DeepSeek R1 0528 Qwen3 8B | DeepSeek | MIT | https://huggingface.co/deepseek-ai/DeepSeek-R1-0528-Qwen3-8B |
| Hermes 4 14B | Nous Research | Apache 2.0 | https://huggingface.co/NousResearch/Hermes-4-14B |
| Phi-4 Mini Instruct | Microsoft | MIT | https://huggingface.co/microsoft/Phi-4-mini-instruct |
| Phi-4 reasoning plus | Microsoft | MIT | https://huggingface.co/microsoft/Phi-4-reasoning-plus |
| gpt-oss 20B | OpenAI | Apache 2.0 | https://huggingface.co/openai/gpt-oss-20b |
| gpt-oss 120B | OpenAI | Apache 2.0 | https://huggingface.co/openai/gpt-oss-120b |
| Devstral Small 2507 | Mistral AI | Apache 2.0 | https://huggingface.co/mistralai/Devstral-Small-2507 |
| Mistral Small 3.2 24B | Mistral AI | Apache 2.0 | https://huggingface.co/mistralai/Mistral-Small-3.2-24B-Instruct-2506 |
| Inkling 2 Mini | Thinking Machines Lab | Apache 2.0 | https://huggingface.co/thinkingmachines/Inkling-2-Mini |
| GLM 4.7 Flash | Z.ai (Zhipu) | MIT | https://huggingface.co/zai-org/GLM-4.7-Flash |
| Nemotron 3.5 Lightning 30B A3B | NVIDIA | OpenMDW 1.1 | https://openmdw.ai/license/1-1/ |
| Laguna XS 2.1 | Poolside | OpenMDW 1.1 | https://huggingface.co/poolside/Laguna-XS-2.1/blob/main/LICENSE.md |
| Qwen 3.6 35B A3B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3.6-35B-A3B |
| MiniCPM5 2B | OpenBMB | Apache 2.0 | https://huggingface.co/openbmb/MiniCPM5-2B |
| Ternary Bonsai 2.5 27B | PrismML | Apache 2.0 | https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF |
| Mellum 2.1 12B A2.5B Thinking | JetBrains | Apache 2.0 | https://huggingface.co/JetBrains/Mellum2.1-12B-A2.5B-Thinking |
| Nemotron 3.5 Bolt E4B | NVIDIA | OpenMDW 1.1 | https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB |
| MiMo V2.6 Distill Qwen 9B | Xiaomi | MIT | https://huggingface.co/XiaomiMiMo/MiMo-V2.6-Distill-Qwen-9B |
| Ornith 1.0 9B | DeepReinforce | MIT | https://huggingface.co/deepreinforce-ai/Ornith-1.0-9B |
| Flint 1.1 | Recursive | Apache 2.0 | https://huggingface.co/RecursiveSI/flint-v1.1 |
| Spark X2.6 4B | SparkLLM | Apache 2.0 | https://huggingface.co/XHToken/Spark-X2.6-4B |
| MiniCPM5 15B A2.5B | OpenBMB | Apache 2.0 | https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B |
| Muse Glimmer 30B | Meta | Apache 2.0 | https://huggingface.co/meta-models/Muse-Glimmer-30B |
| Nemotron 3.5 Super VL 120B A12B | NVIDIA | OpenMDW 1.1 | https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16 |

Cloudless downloads GGUF files from the model publishers or re-packed by
`ggml-org`, `unsloth`, and `bartowski`. Where available, it also uses MLX builds from
`mlx-community`. A re-pack carries the licence of the model it was made from.

Gemma is a model family from Google.

The OpenMDW licence asks for a copy of its text and the publisher's copyright
notice to travel with the model. NVIDIA's copy is in
`licenses/OpenMDW-1.1-NVIDIA-Nemotron.txt`. Poolside's copy is in
`licenses/OpenMDW-1.1-Poolside-Laguna.md`. Poolside also links its
[Acceptable Use Policy](https://poolside.ai/legal/acceptable-use-policy).

## Picture models

| Model | Publisher | Licence | Stated at |
| --- | --- | --- | --- |
| SD-Turbo (Swift Studio) | Stability AI | Stability AI Community License | https://huggingface.co/stabilityai/sd-turbo/blob/b261bac6fd2cf515557d5d0707481eafa0485ec2/LICENSE.md |
| SDXL-Turbo (Clear Studio) | Stability AI | Stability AI Community License | https://huggingface.co/stabilityai/sdxl-turbo/blob/71153311d3dbb46851df1931d3ca6e939de83304/LICENSE.md |
| Z-Image-Turbo (Z-Image Studio and Z-Image Studio Plus) | Alibaba Tongyi-MAI | Apache 2.0 | https://github.com/Tongyi-MAI/Z-Image/blob/26f23eda626ffadda020b04ff79488e1d72004cd/LICENSE |
| FLUX.2 [klein] 4B (FLUX.2 Klein Studio) | Black Forest Labs | Apache 2.0 | https://huggingface.co/black-forest-labs/FLUX.2-klein-4B/blob/e7b7dc27f91deacad38e78976d1f2b499d76a294/LICENSE.md |
| ERNIE-Image-Turbo (ERNIE Image Studio) | Baidu | Apache 2.0 | https://huggingface.co/baidu/ERNIE-Image-Turbo/blob/bc68c81e2a1730a394d5fc9fae70713dee940140/LICENSE |
| Qwen-Image-2512 (Qwen Image Studio and Qwen Image Studio Plus) | Alibaba Qwen | Apache 2.0 | https://github.com/QwenLM/Qwen-Image/blob/6b5e1f5cec987d404be5ac6657db3b9aacb56a89/LICENSE |
| SDXS-512 DreamShaper (Pocket Studio, Android) | IDKiro; GGUF conversion by concedo | CreativeML OpenRAIL++-M | https://huggingface.co/IDKiro/sdxs-512-dreamshaper/blob/76f720262bb051da75666b22c902a78c8e16c763/README.md |

The newer picture models come in parts: the model itself, a text model that
reads the prompt, and an autoencoder that turns the result into pixels. Each
part is a separate work with its own licence.

| Part | Used by | Publisher | Licence | Stated at |
| --- | --- | --- | --- | --- |
| Qwen3-4B-Instruct-2507 | Z-Image Studio, Z-Image Studio Plus | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507/blob/cdbee75f17c01a7cc42f958dc650907174af0554/LICENSE |
| FLUX.1 autoencoder | Z-Image Studio, Z-Image Studio Plus | Black Forest Labs | Apache 2.0 | https://github.com/black-forest-labs/flux/blob/802fb4713906133fcbd0d8dc5351620ca4773036/README.md |
| Qwen3-4B | FLUX.2 Klein Studio | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3-4B/blob/1cfa9a7208912126459214e8b04321603b3df60c/LICENSE |
| FLUX.2 autoencoder | FLUX.2 Klein Studio, ERNIE Image Studio | Black Forest Labs | Apache 2.0 | https://github.com/black-forest-labs/flux2/blob/50fe5162777813d869182b139e83b10743caef15/README.md |
| Ministral 3 3B Instruct 2512 | ERNIE Image Studio | Mistral AI | Apache 2.0 | https://huggingface.co/mistralai/Ministral-3-3B-Instruct-2512/blob/d07744a1b69c36ce86636d90ac03c7ca710d40d4/README.md |
| Qwen2.5-VL-7B-Instruct | Qwen Image Studio, Qwen Image Studio Plus | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen2.5-VL-7B-Instruct/blob/cc594898137f460bfe9f0759e9844b3ce807cfb5/README.md |
| Qwen-Image autoencoder | Qwen Image Studio, Qwen Image Studio Plus | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen-Image/blob/75e0b4be04f60ec59a75f475837eced720f823b6/LICENSE |

Black Forest Labs states the FLUX.1 and FLUX.2 autoencoders under Apache 2.0
apart from the models they came with. Cloudless downloads these parts as GGUF
files re-packed by `leejet` and `unsloth`, and as single files split out by
`Comfy-Org`. A re-pack carries the licence of the work it was made from.

This Stability AI Model is licensed under the Stability AI Community License, Copyright © Stability AI Ltd. All Rights Reserved

Powered by Stability AI

A copy of the agreement is in `licenses/Stability-AI-Community-License.md`. It
allows research and non-commercial use, and commercial use by people and
organisations with less than US$1,000,000 in yearly revenue, who must register
with Stability AI at https://stability.ai/community-license. If you use these
two models for commercial work, that condition applies to you.

## Speech models

| Model | Publisher | Licence | Stated at |
| --- | --- | --- | --- |
| Whisper Base, Small, Large v3 Turbo | OpenAI | MIT | https://github.com/openai/whisper/blob/86098128c0b4f24f0e2aa2994de830614b474227/README.md |

OpenAI states that "Whisper's code and model weights are released under the MIT
License". Cloudless downloads the whisper.cpp conversions of these models from
`ggerganov/whisper.cpp` on Hugging Face. A conversion carries the licence of the
model it was made from. Cloudless picks one by the computer's memory.

## Engines

Cloudless runs models with these programs. Some builds of the app include one;
the others are downloaded on first use.

| Program | Licence | Source |
| --- | --- | --- |
| llama.cpp | MIT | https://github.com/ggml-org/llama.cpp |
| stable-diffusion.cpp (included on Android and in the Mac App Store build) | MIT | https://github.com/leejet/stable-diffusion.cpp |
| whisper.cpp (included in the desktop apps) | MIT | https://github.com/ggml-org/whisper.cpp |
| MLX LM | MIT | https://github.com/ml-explore/mlx-lm |
| CPython and the MLX runtime (Mac App Store, Apple silicon) | Python Software Foundation and individual package licences included with the interpreter and its packages | https://github.com/astral-sh/python-build-standalone and https://github.com/ml-explore/mlx-lm |
| mlx-serve (long-context MLX engine, Apple silicon; included in the Mac App Store build) | MIT, with Apache 2.0 and other parts listed in its NOTICE, which ships beside it | https://github.com/ddalcu/mlx-serve |
| faster-whisper | MIT | https://github.com/SYSTRAN/faster-whisper |

## App foundation

Built on a distilled copy of [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
Its licence is kept in `LICENSE.t3code`.

## Offline document search

Cloudless includes an 8-bit conversion of MinishLab's MIT-licensed
[potion-base-8M](https://huggingface.co/minishlab/potion-base-8M/tree/bf8b056651a2c21b8d2565580b8569da283cab23)
embeddings and vocabulary. See licenses/model2vec-MIT.txt. To reproduce the
conversion, download model.safetensors and tokenizer.json at that revision
and run `node scripts/pack-search-model.mjs <download-directory>`.
