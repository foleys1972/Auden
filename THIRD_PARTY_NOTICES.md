# Third-party notices

Auden is licensed under the GNU AGPL-3.0 (see [LICENSE](LICENSE)). It includes, or was derived from, the third-party works listed below. Each is used under its own licence, which is reproduced or referenced here.

Dependencies installed by `npm install` or `pip install` are not included in this repository. Each one carries its own licence, which you can find in `package-lock.json`, `requirements.txt` and the installed packages.

## drachtio-siprec-recording-server

Auden Capture was originally derived from
[drachtio-siprec-recording-server](https://github.com/drachtio/drachtio-siprec-recording-server).
The test capture `capture/test/scenarios/pcap/g711a.pcap` also comes from that project.

```
MIT License

Copyright (c) 2018 Dave Horton

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

A copy is kept in [capture/LICENSE.drachtio-MIT](capture/LICENSE.drachtio-MIT).

## Silero VAD

`capture/server/models/silero_vad.onnx` is the Silero voice activity detection model from
[snakers4/silero-vad](https://github.com/snakers4/silero-vad), MIT License, Copyright (c) 2020-present Silero Team.

## Speech recognition engines (optional, not bundled)

Auden Oversight can use these engines when you install them yourself. None of them is included in this repository:

- [OpenAI Whisper](https://github.com/openai/whisper): MIT License
- [whisper.cpp](https://github.com/ggml-org/whisper.cpp): MIT License
- [faster-whisper](https://github.com/SYSTRAN/faster-whisper): MIT License
- [WhisperX](https://github.com/m-bain/whisperX): BSD 2-Clause License

Cloud speech services (OpenAI, Microsoft Azure Speech, Deepgram, AssemblyAI, Google Cloud) are used under each provider's own terms, with your own account and keys.

## Auden Tester components (not bundled)

Auden Tester needs PJSIP ([pjproject](https://github.com/pjsip/pjproject), GNU GPL version 2 or later), which you supply yourself. It also uses NuGet packages that are restored at build time, including Avalonia (MIT), NAudio (MIT), Concentus (BSD-3-Clause), BouncyCastle (MIT), gRPC for .NET (Apache-2.0), StackExchange.Redis (MIT), LiveCharts2 (MIT) and Microsoft.Extensions (MIT).

## Trademarks

Product and company names in this repository, such as Cisco, BT, IPC, Speakerbus, AudioCodes, Ribbon, Bloomberg, Microsoft, Zoom, Genesys, OpenAI, Deepgram, AssemblyAI, Google and Amazon, are trademarks of their owners. They are named only to describe interoperability. Auden is not affiliated with, endorsed by or sponsored by any of them.
