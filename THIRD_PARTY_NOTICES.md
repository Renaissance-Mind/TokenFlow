# Third-Party Notices

TokenFlow includes implementation ideas and behavior derived from the following MIT-licensed
projects. The adapter and product references are not runtime dependencies;
runtime libraries are identified separately below.

## ccusage

- Project: https://github.com/ccusage/ccusage
- Copyright: Copyright (c) 2025 ryoppippi
- License: MIT
- Used for: local agent source discovery patterns, token field mapping, Kimi/Qwen parsing behavior,
  Grok/ZCode ledger accounting, Antigravity protobuf field mappings, OpenClaw SQLite migration,
  Codex compaction/fork deduplication and Flex tiers, Pi stores, Copilot session/OTel reconciliation
  and test fixtures, and cost accounting semantics.
- Native source diagnostics, identity/plan pricing resolution and November 20 regressions are derived from
  ccusage commit `7e789e8b22f7bc4f9bd3c3b3980d136e4b58bedf` under the MIT license.
- Qwen and Hermes token accounting, Kilo recorded-cost handling, and Copilot cross-file attribution
  follow ccusage changes through `0b25fcdfd8d540b6c8086eb131e922ea6662dfb1`.
- The Codex `issue_2046` regression fixture comes from ccusage commit `e4f0ea9` under the MIT license.
- Copilot receipt and dsh route/compaction fixtures in `test/fixtures/ccusage-nov19` come from
  ccusage commit `7ac5f2329fe1cd6bed5645867b18703ad86aaba5` under the MIT license.

## cc-switch

- Project: https://github.com/farion1231/cc-switch
- License: MIT
- Used for: model alias/pricing references and coding-provider usage behavior research.

## vibe-usage

- Project: https://github.com/vibe-cafe/vibe-usage
- License: MIT
- Used for: CLI product-flow references around local collection and upload.

## DeepSeek Harness

- Project: https://github.com/deepseek-ai/deepseek-harness
- Copyright: Copyright (c) 2026 DeepSeek
- License: MIT
- Used for: dsh Session log discovery, versioned physical formats, token-field semantics,
  inherited-history boundaries, and retry/settlement accounting. TokenFlow reads local
  logs with its own adapter and does not run or vendor the harness.

## fzstd (runtime dependency)

- Project: https://github.com/101arrowz/fzstd
- Copyright: Copyright (c) 2020 Arjun Barrett
- License: MIT
- Used for: streaming decompression of local Codex and dsh Zstandard session logs on Node.js 20+.

## Undici (runtime dependency)

- Project: https://github.com/nodejs/undici
- Copyright: Copyright (c) Matteo Collina and Undici contributors
- License: MIT
- Used for: stable HTTP/1.1 connection pooling for the standalone CLI across supported Node.js versions.

## smol-toml (runtime dependency)

- Project: https://github.com/squirrelchat/smol-toml
- License: BSD-3-Clause
- Used for: parsing Codex service tiers and selected profiles from local TOML configuration.

Copyright (c) Squirrel Chat et al., All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted
provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR
OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.

## Desktop interface assets

- Feather icons 4.29.2: https://github.com/feathericons/feather, MIT, Copyright (c) 2013-2023 Cole Bemis. Bundled copies and the license are in `desktop/renderer/icons/` and `desktop/dashboard/editor-icons/`.
- Google sign-in mark: https://www.gstatic.com/firebasejs/ui/2.0.0/images/auth/google.svg, used to identify the Google sign-in provider. Google and its logo are trademarks of Google LLC.

## MIT License Text

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial
portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

Cline regression fixtures in `test/fixtures/cline` are copied from ccusage commit `968bafa` under the MIT license reproduced above.
