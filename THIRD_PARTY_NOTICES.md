# Third-party notices

## Orca (stablyai/orca)

Design of the agent hook channel (state names, hook-event flow) is informed by
<https://github.com/stablyai/orca> at commit 45b82e6
(`src/main/agent-hooks/README.md`, `installation/managed-agent-hook-registry.ts`).
The implementation in this repository is written independently; the notice is kept for attribution.

License text of that commit (`LICENSE`):

```
MIT License

Copyright (c) 2026 Lovecast Inc.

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

## Orca: сбор памяти процессов macOS

Разбор вывода `top -l 1 -stats pid,mem` и правило «один PID — один владелец» в `app/server/src/memory/darwin.ts`
и `app/server/src/memory/collector.ts` адаптированы по мотивам
<https://github.com/stablyai/orca/tree/45b82e6/src/main/memory>
(`darwin-process-footprint.ts`, `collector.ts`), commit 45b82e6. Electron, нативный helper, имя и логотип проекта не перенесены.
Лицензия — MIT, Copyright (c) 2026 Lovecast Inc.; полный текст приведён выше в разделе «Orca (stablyai/orca)» и относится к этому разделу тоже.
