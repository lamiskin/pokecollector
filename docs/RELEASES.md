# Fork release register

One row per published `fork-v*` release. The GitHub release notes are the
user-facing summary: curated highlights plus generated upstream/fork comparisons,
test results, pinned images and deployment guidance. The attached
`release-manifest.json` is the artifact provenance record (tag, fork SHA,
upstream base and mirror tip/lag, prior-release comparison, platform, digests and
test evidence). This register records what was published and where Prod came
from.

Images live under `ghcr.io/<owner>/pokecollector-{backend,frontend}` and are
pulled by digest, never rebuilt on the server.

| Tag | Fork SHA | Upstream base | Backend digest | Frontend digest | Published |
| --- | --- | --- | --- | --- | --- |
| `fork-v1.55.1-2` | `66578ed` | `5df7cea` (1.55.1) | `sha256:6078eb8c9cfe18678d28929b46e2c858937494c5fc79b2e87561a23df8f7f982` | `sha256:e66591d2b06b0f6d559946d21ebd1bbda019a45d14a38b7543d130b45a67f836` | 2026-11-04 |
| `fork-v1.55.1-3` | `0b2e576` | `5df7cea` (1.55.1) | `sha256:70a8238ea6626fd42264b36271f0286c0fe7d05bb99181fdda138ebf7d9f759e` | `sha256:85ba0d6472172e938dfae735800a0277c348ad86fd85cf03a2907ffd38cff075` | 2026-11-04 |
| `fork-v1.55.1-4` | `434e8a7` | `5df7cea` (1.55.1) | `sha256:c17d913efc5bb5744ee0ef30977e6187bbb8d8f1856e460203d357f1513f2982` | `sha256:0f562a20ce6d96a8287786637f4b57a91de297b23b4c4514bb5d0fb9ff724559` | 2026-11-04 |
| `fork-v1.57.9-1` | `72d5824` | `56cc1bb` (1.57.9) | `sha256:9ffc63c79145e70a71c6c5792c124f4ac979d015651da3fe321c4d35e82c7b1f` | `sha256:cfed8287399d526c7cb15f81a3f782960839ab0e50e881844733fd8be80fa002` | 2026-11-21 |
| `fork-v1.57.9-2` | `b20e005` | `56cc1bb` (1.57.9) | `sha256:a2ff83d502c3ee05b9c197dfb434d33932b8ec734dfcbe392b5eedf441dc42a9` | `sha256:ebfed8986b86b03dc5b7c813fa27bffcc75fee5d755559be8d7797ea774ec364` | 2026-11-21 |
| `fork-v1.57.9-3` | `f5e7608` | `56cc1bb` (1.57.9) | `sha256:a3bc05da75e69c7e3786fbd1407ce48c2a5756b3c8affee6df8fb8d75911dd37` | `sha256:3137e814afbeea1044d6c10e44a5a542c4e721f155f9dca56d04b8ab134b0a8d` | 2026-11-21 |
| `fork-v1.57.9-4` | `f8b0fef` | `56cc1bb` (1.57.9) | `sha256:4af20b41bfc14a568cb54f85c39e3d8b33dd887b430a6fa098ce6d896e81ca64` | `sha256:0da5057abab4635182514973877161916c27eded70874e9f4fd0090c2a1c75e3` | 2026-11-21 |
| `fork-v1.57.9-5` | `78fe61e` | `56cc1bb` (1.57.9) | `sha256:332ac5d8a9f3aff651b44264e36d0ec4a080f42494a7c6ad1a85281914dead83` | `sha256:e81a344e696d6847c7a32d89acc77034fd92de9a76c3e39a3964b1bf5083b39c` | 2026-11-21 |
| `fork-v1.57.9-6` | `cd436c7` | `56cc1bb` (1.57.9) | `sha256:9782b938799f5745a4aeb1ad8d6f7f53674ba8d317fde7f54499031d59c29095` | `sha256:164336dc9db860de1115233790511078a6ce4893316bdfe2683092887bcfcdb1` | 2026-11-22 |
| `fork-v1.57.9-7` | `3415243` | `56cc1bb` (1.57.9) | `sha256:bc2f0aa0304502fe69f5b78fab717c0167d8c131fdfb621f7d54f1be586e0246` | `sha256:b62253e24f39a27558f9790e75c55a5e8630903686fbc12d924fe6f2bdc72e0b` | 2026-11-22 |
| `fork-v1.57.9-8` | `45d99b6` | `56cc1bb` (1.57.9) | `sha256:2b7dfe716f94f39d7697aee92cb6791bf2aa3dfaeb1b64295a3261f0d821ad5b` | `sha256:adca34f67b92095b11fb6af7b30542c5f54d9ae41810dbc20418823e28b4f4bf` | 2026-11-22 |
| `fork-v1.57.9-9` | `13896fb` | `56cc1bb` (1.57.9) | `sha256:be7ba02fe1b9162cad4f477a8cb9a62ded69ede7f1eccc84e5492a78e3c2f2f2` | `sha256:943ca20932ad19436778b21ace56218554886ca9673c22512deace9c43f264a2` | 2026-11-23 |
| `fork-v1.57.9-10` | `c60997e` | `56cc1bb` (1.57.9) | `sha256:9ea3aa8e8c4353b47ee17a42e5e0d545f6789419cf027521093c5efd870654fc` | `sha256:f1efea36eb609ebe607739fdc1817d1216a7624eec6a33bca4e4db7ab9a19400` | 2026-11-23 |
| `fork-v1.57.9-11` | `9aef25e` | `56cc1bb` (1.57.9) | `sha256:d5261423d6535fe09a75a7e332c7da65b3a01db108bef52a57d6196d1601afde` | `sha256:235f6628ba4ae8498336ed600ff016c49df3ba1c8ac243447c8c7e5e163f5092` | 2026-11-23 |
| `fork-v1.58.4-1` | `ee1a68d` | `3cf82e3` (1.58.4) | `sha256:806d07f9c5a1ac10a07d3335b93907bd0d60f3d31a009b1ae4ea1a8a120d6daa` | `sha256:c19d566d90d3ac1782235ce132511dbc54985eb7a58dd0bbab655b37f4497e43` | 2026-11-25 |
| `fork-v1.60.0-1` | `1b884cf` | `9e81521` (1.60.0) | `sha256:4380276e67e8695a0bafde5e72b84f337ecdc2f6c9f406230cfe546f64e254a9` | `sha256:b5b07ed6b490b95676ba6e541fe54cd697c50be82f95a96b0a6de526683469f7` | 2026-11-26 |
| `fork-v1.62.1-1` | `3a645f9` | `322f234` (1.62.1) | `sha256:f8aaea7efd75b4688e8d7b1a3a851904de9e118015eaebb76175a7d71e617c5e` | `sha256:b210baf33e98d48448890af78fdf3f5484166bdd96f2380601b608f1bc661ae7` | 2026-12-02 |
| `fork-v1.62.1-2` | `110a8f4` | `322f234` (1.62.1) | `sha256:49d84e46d33c5352a1df9d5a3c012767da00ea65c38a47ecb5ba3627742ea5c4` | `sha256:edbc6ae202bace2e178f43e09e84cc928de1253ace8a881d4447fcfc7f280cba` | 2026-12-06 |
| `fork-v1.65.0-1` | `cfffc6e` | `b17242f` (1.65.0) | `sha256:b429679d7861b6c1c4560db492d936bd5af4c5d5a47bf4d709a92b816cc2d453` | `sha256:8b35ebcc192497d19f7684540939c19028ba355a04af69e670c2b8c4b983e47a` | 2026-12-07 |
| `fork-v1.67.1-2` | `8a74b19` | `505bf9d` (1.67.1) | `sha256:99a3d8d8e86da5b4cf8c5a07c5bb6316690671fa8e4b7c59b003922da893bb0e` | `sha256:39f6557065ba7aaec5feba82e236d1d793c9028a6d5201c9d60811dcaa83cd55` | 2026-12-19 |
| `fork-v1.67.1-3` | `c192369` | `505bf9d` (1.67.1) | `sha256:1ae385ae561de332eb7445f6329e9f8b0aa2987b9a108c41a2d78ae69c29790e` | `sha256:693c436ecb2f21e5868f5c4727a2800ebc9d07db803ee9396522655d8474492f` | 2026-12-25 |
| `fork-v1.67.1-4` | `72a5c86` | `505bf9d` (1.67.1) | `sha256:99cae0d6cad4535372ca4fa3649787c1b3b8691cf2ce57dbeb18fa006cd7fe48` | `sha256:c8e7ce740848c292913d2b00d46af94641a4d1803270301014ddf220460ee7ef` | 2026-12-26 |
| `fork-v1.67.1-5` | `67a7f9d` | `505bf9d` (1.67.1) | `sha256:4be5319e5c36ee779dab565be7c2441ec8d4b2572313995b19e67974062a48ba` | `sha256:dfb1614758bcb603be6cd1fd0466602c90ad0933db6efa6ceb6b38b7be02259e` | 2026-12-27 |
| `fork-v1.67.1-7` | `78bf592` | `505bf9d` (1.67.1) | `sha256:0b72ee17503e47b28780f98ac786c74e3a82234219c5a0b11b5bf0d033b50c20` | `sha256:c253b38e18aef2cafd74c7ae6d4f541008659d510963684a34008b5e73fff38b` | 2026-12-28 |
| `fork-v1.67.1-8` | `88c89dd` | `505bf9d` (1.67.1) | `sha256:bf6d0dae2dff41455b97fb853770abaa089a897c9c34f8a657a28319e7e12ff8` | `sha256:58a45e746fb00a278cf23238cb17f3bd5d98a7f141c1566bb71f0b6d46a2772a` | 2026-12-28 |
| `fork-v1.67.1-9` | `209a830` | `505bf9d` (1.67.1) | `sha256:df9496b539cb72c80510157d5840719e6d8857215314ed68f67db246abea2e2d` | `sha256:89f65ac43c16526efdeee486450c9d682daf044b8b6e04a3b1c7d3d083b3f905` | 2026-12-28 |
| `fork-v1.67.1-10` | `9ba4b9a` | `505bf9d` (1.67.1) | `sha256:c29172098218a0a84a10b2dd188259eb7abb4dc9f3574598295dfd091b9b747f` | `sha256:49845d27a50f54a1c548b2e21bde5301c0650a03eb8db3d5672ccb079336d615` | 2026-12-28 |
| `fork-v1.67.1-11` | `5bef6d0` | `505bf9d` (1.67.1) | `sha256:8fed0b7b4241805b215231d02eda77536fcce4c2d315b849cccb67f420a39ad3` | `sha256:606c5117ddecc349571bfd1971b6d0ecbf9374f09a6352ab18122596aa79ed94` | 2026-12-29 |
| `fork-v1.67.1-12` | `86e6168` | `505bf9d` (1.67.1) | `sha256:66441c50f39da41e5e55f3b64d40010257f56d5f5814457fea587a11e91991a5` | `sha256:67671d6715f66a6192ea9085a307b395b77fff4186e1cffa4a729478290b2ecb` | 2026-12-29 |
| `fork-v1.67.1-13` | `f589c20` | `505bf9d` (1.67.1) | `sha256:12060570ef1f7408170ce27792f8e8adf6da09ca5996061f77ef7d181fdb7213` | `sha256:99433a27d11adfd5e12916a5eaad9a17a89de6dc72bd7413e9703a4f224bb354` | 2026-12-31 |
| `fork-v1.67.1-14` | `5ccdd5c` | `505bf9d` (1.67.1) | `sha256:5d55f2d361bcce8a732cea3b5ff15f7237804207f96e7c250d9bc1e52296944d` | `sha256:179bd25e041d05f1ee50c28d07a7efb61a49a85529ac30a58b5f9d59aecf0d17` | 2026-12-31 |
| `fork-v1.67.1-15` | `475fee6` | `505bf9d` (1.67.1) | `sha256:55d201b91d5c59b1ee679f0ec5b5cd2658962cd166057e17a2debe7a0384e84a` | `sha256:95cdebebac809173fb0e181d1bedbb2cb6d6093e4f2cccfabaf489d9fee37d0a` | 2027-01-01 |
| `fork-v1.67.1-16` | `e72b705` | `505bf9d` (1.67.1) | `sha256:fb72d5803aaf63b14ba82d5452402b08bac6b7bf44c37845c49fd7c942c29685` | `sha256:aee3aa461e58d49246dbdf025364153babe0104bcb140c2a65459e6a57c49072` | 2027-01-01 |
| `fork-v1.67.1-17` | `74ebe6e` | `505bf9d` (1.67.1) | `sha256:0a38aaa766d4591026471302b4d6f63bfab87bf6861c9258ffac59767ed1df23` | `sha256:a3ea9fd783b1941443b886a4a6527d5d63f21a2c2c2de1205ebe952584c7767f` | 2027-01-01 |
| `fork-v1.67.1-19` | `2455f2f` | `505bf9d` (1.67.1) | `sha256:8e78c96bc0d6f52b9465e4151096cc0fb5560d1e619400b1b7bbc02c214fc96f` | `sha256:9a4e362a67a80ecdeb7aaeb116a19f71a399b6352fa06fbb555ecd089cb40594` | 2027-01-02 |
| `fork-v1.67.1-20` | `b72f1a7` | `505bf9d` (1.67.1) | `sha256:ca792e1f006aa4fa8ddb1fa86476a97c92bf0a88833025264ad001cc9b7b72b4` | `sha256:0603bd8b5fe428a7627d88fdbd60c9e6d280b8cc34fd225238ef472792082efa` | 2027-01-02 |

`fork-v1.55.1-1` is deliberately absent: it is a local annotated tag on
`2f3c2b8` (the OIDC release candidate) and names the local images Prod ran
before the first published release. It was never pushed and predates the release
workflow.

`fork-v1.57.9-12` was prepared but never tagged: its notes were folded into
`fork-v1.58.4-1`, and the draft notes file and its duplicate assets were removed
so this directory holds one file per published tag.

`fork-v1.67.1-1` was tagged but never published: its notes did not list the
release PR, so validation stopped before building. `fork-v1.67.1-2` replaces it.

`fork-v1.67.1-6` was tagged but never published: its publish run was cancelled
before any image was built, to include one more fix. `fork-v1.67.1-7` replaces it
and carries its notes.

## Adding a release

Before running either a dry run or a publish, commit
`docs/release-notes/<exact-fork-tag>.md` with highlights verified against the
tagged tree. The workflow enforces two checks before it builds anything:

- **Coverage.** Every PR merged since the previous release that changed
  application code must be named in the highlights file, otherwise the run fails
  and lists what is missing. Docs-only and test-only PRs are exempt. Name PRs in
  a hidden marker so the visible notes stay readable, for example
  `<!-- release-coverage: #10 #11 #12 -->`; the marker may sit anywhere in the
  file, and a plain mention such as `#12` also satisfies the check.
- **Register.** The previously published release must already have its row in
  this file; a release cannot be cut while the last one is unrecorded.

Start from [`release-notes/TEMPLATE.md`](release-notes/TEMPLATE.md);
do not treat ancestry as evidence that a feature shipped. The workflow fails if
the exact-tag file is missing or empty. Review the generated GitHub notes and
manifest in the dry-run artifact, including the point-in-time `origin/main`
mirror tip and lag, before publishing. After publication, add a row here on
`fork/main` from the manifest. Record only public tags, commit SHAs, digests and
dates; environment-specific detail belongs in the operator's private record.

Release highlights must include screenshots for user-visible visual changes
when an image materially clarifies the change; they are expected for visual
features and substantial UI changes. Omit them for internal/non-visual changes,
when the prose is already clear, or when a safe screenshot cannot reasonably be
made; briefly explain an omission for a visual change. Commit the images under
`docs/release-notes/assets/<exact-fork-tag>/` before tagging and reference them
inline by absolute, tag-pinned URL, for example
`https://raw.githubusercontent.com/lamiskin/pokecollector/<exact-fork-tag>/docs/release-notes/assets/<exact-fork-tag>/<file>.png`;
the release body is generated from the committed highlights file, so relative
paths do not resolve. A screenshot added to an already-published release cannot
use a tag-pinned path, because the tag tree is immutable: attach it to that
release instead and link
`https://github.com/lamiskin/pokecollector/releases/download/<exact-fork-tag>/<file>`.
Crop to the changed UI, keep each file small (roughly 1200 px wide, a few
hundred KB) and give every image alt text. Use demo data only: the repository
and the published notes are public, so a screenshot must not show a real
collection, personal names or email addresses, OIDC identities, API keys,
private hostnames or addresses, or browser chrome containing a URL.
