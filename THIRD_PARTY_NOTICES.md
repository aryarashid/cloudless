# Third-party notices

Cloudless is MIT licensed (see `LICENSE`). It does not ship any model. When you
install a model, Cloudless downloads it from the publisher's Hugging Face
repository to your computer, and the model keeps its publisher's licence.

This file lists those licences as each publisher stated them on 2026-12-02. It
is a reading of the publishers' pages, not legal advice. The same list lives in
the model catalog, and a test keeps the two in step.

## Chat models

| Model | Publisher | Licence | Stated at |
| --- | --- | --- | --- |
| Qwen 3.5 0.8B, 2B, 4B, 9B, 35B A3B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen |
| Qwen 3.8 27B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3.8-27B |
| Qwen3 Coder 30B A3B | Alibaba Qwen | Apache 2.0 | https://huggingface.co/Qwen/Qwen3-Coder-30B-A3B-Instruct |
| Gemma 4 E2B, E4B, 12B, 26B A4B, 31B | Google | Apache 2.0 | https://ai.google.dev/gemma/docs/gemma_4_license |
| DeepSeek R1 0528 Qwen3 8B | DeepSeek | MIT | https://huggingface.co/deepseek-ai/DeepSeek-R1-0528-Qwen3-8B |
| Hermes 4 14B | Nous Research | Apache 2.0 | https://huggingface.co/NousResearch/Hermes-4-14B |
| Phi-4 reasoning plus | Microsoft | MIT | https://huggingface.co/microsoft/Phi-4-reasoning-plus |
| gpt-oss 20B | OpenAI | Apache 2.0 | https://huggingface.co/openai/gpt-oss-20b |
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

Cloudless downloads GGUF files from the model publishers or re-packed by
`unsloth` and `bartowski`. Where available, it also uses MLX builds from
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

This Stability AI Model is licensed under the Stability AI Community License, Copyright © Stability AI Ltd. All Rights Reserved

Powered by Stability AI

A copy of the agreement is in `licenses/Stability-AI-Community-License.md`. It
allows research and non-commercial use, and commercial use by people and
organisations with less than US$1,000,000 in yearly revenue, who must register
with Stability AI at https://stability.ai/community-license. If you use these
two models for commercial work, that condition applies to you.

## Engines

Cloudless runs models with these programs. Some builds of the app include one;
the others are downloaded on first use.

| Program | Licence | Source |
| --- | --- | --- |
| llama.cpp | MIT | https://github.com/ggml-org/llama.cpp |
| stable-diffusion.cpp | MIT | https://github.com/leejet/stable-diffusion.cpp |
| whisper.cpp | MIT | https://github.com/ggml-org/whisper.cpp |
| MLX LM | MIT | https://github.com/ml-explore/mlx-lm |
| faster-whisper | MIT | https://github.com/SYSTRAN/faster-whisper |

## App foundation

Built on a distilled copy of [pingdotgg/t3code](https://github.com/pingdotgg/t3code).
Its licence is kept in `LICENSE.t3code`.
