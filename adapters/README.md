# Native Resource Workers

`python/worker.py COMMAND` reads one UTF-8 JSON object from stdin and emits one
JSON object on stdout. Success is `{ "ok": true, "result": ... }`; failures are
`{ "ok": false, "error": { "code": ..., "message": ... } }` with exit code 2.

| Command | Input paths and values | Result |
| --- | --- | --- |
| `catalog` | none | Installed native engine and play-assist capabilities |
| `probe` | `gameDir` | Engine, native capabilities, unpack/dependency requirement |
| `extract` | `gameDir`, `workspaceDir` | Frozen baseline, complete text units, context, protected tokens, source fingerprint |
| `validate` | `workspaceDir`, optional `translations` | Protected-field and token validation |
| `roundtrip` | `workspaceDir` | No-change native roundtrip proof |
| `build` | `workspaceDir`, `outputDir`, `translations` | Native game data with a verified build manifest |
| `assemble` | `gameDir`, `workspaceDir`, `buildDir`, `outputDir`, optional `fontPath` | Full copied game, font/display runtime, source fingerprint check and absolute protocol-only `launchPath` |
| `finalizeRgssArchive` | `gameDir`, `workspaceDir`, `outputDir` of a deferred VX Ace assembly | Verified RGSS3A and member readback receipt after supplemental text and images |
| `verifyRgssSource` | `gameDir`, `workspaceDir` | Rechecks the original RGSS3A and the loose delivery inputs against their import hashes |
| `zip` | `sourceDir`, `filePath`, optional `release` | ZIP and SHA-256; release mode filters private saves/caches |
| `unzip` | `filePath`, `outputDir` | New directory with path/collision/symlink validation |

`workDir` aliases `workspaceDir`; `outDir` aliases `outputDir`.
`translations` entries contain `legacyId` (or `id`), `translation`, optional
`notes`. Missing IDs retain accepted editable values. Duplicate IDs are errors.
The product owns the portable unit IDs; native bindings stay in the local work.

## Engine Coverage

MV/MZ use JSON native data. VX Ace, VX and XP use Marshal string-span patching,
including XP's command-101 first line and the older vocabulary structures.
RGSS v1/v3 archives are unpacked into a private workspace. VX Ace records archive
ownership, loose overrides and shadowed startup scripts. For RGSS3A,
`assemble` accepts `rgssArchiveMode` (`original` or `loose`). The desktop
uses `deferRgssFinalize` to stage all edits before sealing the original format.
External fonts and bootstrap files travel with the product. Live assist needs
a loose script for restoration, so the desktop defaults to loose delivery when
assist is on. Ambiguous loose overrides block original-format delivery.

The v3 writer requires the original archive and its SHA-256 (or a current
unpack receipt). It accepts replacements for existing members, preserves table
order, path bytes, keys, gaps and trailing data, and copies unchanged ciphertext.
It checks the staged archive against every member before publication. A build
without changed members reproduces the source archive byte for byte. Original
VX Ace player loading, fonts and gameplay require separate runtime acceptance.

WOLF uses the MIT WolfTL codec for native text and the bundled MIT UberWolf CLI
to unpack archives privately. The effective Data tree includes loose overrides.
Each physical resource has its own encoding evidence, frozen file hash and
codec hash. Database values bind to the matching `.dat` and `.project` pair.
Older workspaces recover this evidence from their frozen baseline. An unknown
format or inconclusive legacy encoding blocks edits to the affected resource.

The adapter restores control sequences before checking each edited code point
with the resource's encoder and decoder. A `WOLF_TEXT_ENCODING` diagnostic
identifies the physical file, JSON pointer, unit and character position,
including encodable aliases that decode as a different character. The pinned
Windows WolfTL executable also rejects supplementary-plane characters such as
U+20000 in Unicode resources. In the
workbench, edit the translation or explicitly use the source for this export.
The latter records the source digest and revision separately from the human
final. Editing the final requires a new decision. Source and structure checks
apply to every export, including units delivered in the original language.
Unchanged native resources retain their baseline bytes. The finished Data tree
is re-exported and compared with the approved display fields and surrounding
structure. The primary Title remains a protected save identity.

The pinned codecs establish resource-level readback. Loading this delivery
in the target player, glyph rendering and save compatibility remain unverified.

LCF 2000/2003 uses the MIT liblcf `lcf2xml` codec. It protects native command
structure, groups dialogue continuations, selects database display fields and
checks a full native/XML re-export. Extraction uses the original codepage
(default 932); edited Chinese builds use codepage 936 with strict conversion.
Reports distinguish native-data proof from runtime/font compatibility. The
original RPG_RT runtime and its bitmap font need an appropriate Chinese runtime;
the desktop product can include a separate EasyRPG player for that purpose.

Environment paths:

* `PINHAO_TOOLKIT`: bundled tutorial parser directory.
* `PINHAO_WOLFTL`: WolfTL executable; local development also checks
  `local/dependencies/wolftl/WolfTL.exe`.
* `PINHAO_UBERWOLF`: UberWolf CLI; local development also checks
  `local/dependencies/uberwolf/UberWolfCli.exe`.
* `PINHAO_LCF2XML`: liblcf codec; local development also checks
  `local/dependencies/lcf/lcf2xml.exe`.

Font and default-name display templates are independently authored. Old custom
actor names retain their values. MV/MZ message layout has synthetic tests for
both character-rendering APIs and page continuation. Actual game launch,
custom-plugin interaction and glyph rendering are runtime acceptance steps.
Source paths are confined to private worker metadata and protocol responses;
the assembled game report uses relative paths. Release ZIPs remove private
saves, MTool sidecars and caches.

## Tests

```powershell
python -X utf8 -B -m unittest discover -s adapters/python -p 'test_*.py' -v
```

Tests create neutral fixtures beneath `local/native-tests`, preserve original
bytes, and exercise native build, complete assembly, font/name bootstrap, ZIP
privacy filtering and path validation. `verify_local_sample.py` can additionally
verify an existing game read-only, retaining only counts/hashes in its report.
