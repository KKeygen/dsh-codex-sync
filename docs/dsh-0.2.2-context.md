# DSH 0.2.2 compatibility and oversized imported context

Local release: `1.6.3-local.20261107.1`, based on the combined KKeygen PR #5 (Zstandard rollouts) and PR #6 (saved conversation titles). No remote push or publication is required.

## Protocol and UI

The desktop renderer uses `dsh-app://app/`, so relative HTTP fetches are not a valid host transport. This version uses the official Connection RPC interface and registers a stable **Settings → Codex Sync** entry, alongside the legacy sidebar shortcut. Migration stages and format version are loaded from the active DSH installation before development fallbacks, rather than selecting the longest installed chain.

## Catalog responsiveness

For indexed rollouts, the picker reads only Codex SQLite metadata rather than parsing gigabytes of conversation text to display titles. Files missing from the index keep the original reader fallback. This is a preview, not file-integrity validation: actual import still reads and validates the selected source, including compressed frames and decoded-size checks.

## End-to-end context, not log size

The official DeepSeek API documents a total 1,048,576-token input-plus-output context window. `deepseek-v4-flash` is a legacy alias for the newer Flash route. Other providers (including OpenCode) may enforce different limits: this implementation queries DSH's actual selected provider/model metadata and reserves the configured output budget. The official ceiling is applied only to known official DeepSeek routes, not assumed for third parties.

DSH 0.2.2's local meter uses characters divided by four. This is especially optimistic for Chinese, JSON and tool-heavy histories. Native compaction also sends its selected original history to the model, so the compaction call can itself overflow.

Normal model requests are unchanged. The actual API decides whether they overflow; there is no extra byte-estimate gate on conversation continuation. For an oversized native compaction call on a `codex-` imported session, this plugin:

1. Applies the host's request-time file/image/tool projections.
2. Counts a conservative UTF-8 serialized envelope bound, including system content, tools, history and framing, plus priced images, reserved output and headroom. This is **not an exact tokenizer count** or a claim that byte counts equal API tokens.
3. Sends all selected source fragments through bounded map/reduce summary calls on the same provider, model and session. Session-scoped privacy/checkpoint middleware still runs.
4. Returns one native summary only when every chunk and the final consolidation finish successfully. Native DSH owns the durable replacement and retains all original events. No imported history is truncated or deleted.

Cancelled, empty, truncated or non-convergent summaries produce observable errors rather than a successful partial checkpoint. Summaries are inherently lossy; the complete source event log remains available. Images use native offload recovery rather than silently dropping visual content. Existing tiny media requests retain their normal behavior. Incremental re-import ignores native replacement checkpoint messages when comparing the original Codex user-message prefix.

The additional model calls happen only when the user invokes native compaction or the host starts its overflow recovery. Installation/import alone makes no summary API calls. Costs and actual API-reported usage depend on the selected provider. A provider that advertises inaccurate limits can still return an overflow error; metadata is not a substitute for actual endpoint measurement.

## Verification and scope

Offline tests cover Connection envelopes, UI rendering, titles, compressed rollouts, lossless source chunking, full-envelope bounds, cancellation and incomplete summaries, image/file projections, native 0.2.2 format migration, compaction and persistence roundtrips. The native integration test uses the real DSH LLM/session/compaction services with a synthetic provider, explicitly invokes the host's context-overflow recovery and verifies a successful continuation and unchanged original events. It does not send private conversations to a real model or run a live provider-boundary experiment.

DSH's native range selector retains the latest surface message even with zero retained tokens. A single oversized newest message may therefore require a short new user turn before that prior message enters the compactable prefix; this plugin does not rewrite native selection rules or hide that limitation.

References: https://api-docs.deepseek.com/api/list-models/ and https://api-docs.deepseek.com/quick_start/token_usage/ .
