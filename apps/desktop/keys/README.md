# Desktop update public keys

`stage.pub` and `prod.pub` list the Ed25519 public keys RA Code Desktop trusts to verify the
`latest*.yml` manifests on its Riparian update feed and their detached `.sig` files.

Each non-comment line is one standard base64 raw 32-byte Ed25519 public key, in the format and key
ID (`kid`, unpadded base64url of the first 12 bytes of its SHA-256) of Riparian Desktop's
`desktop/keys/` in `RiparianAi/riparian`. Blank lines and `#` lines are ignored.

A `.sig` file is one line, `v1 <kid> <base64 signature>`, signing:

```
"riparian-racode-update-v1\n" || "<edition>\n" || "<manifest name>\n" || <manifest bytes>
```

where `<edition>` is `cloud` or `onprem`. The RA Code prefix keeps Riparian Desktop manifests
from verifying here even when both share a Stage key, and the edition keeps Cloud and On-Prem
manifests apart.

`scripts/lib/riparian-update-config.ts` bakes the keys for `RIPARIAN_KEY_SET` (`stage` by default)
into the build:

- A release build (`RIPARIAN_RELEASE=1`) needs at least one key in the selected file and refuses
  `RIPARIAN_UPDATE_PUBLIC_KEY`.
- Any other build uses `RIPARIAN_UPDATE_PUBLIC_KEY` (comma- or space-separated keys) if set, or the
  selected file. With no key it bakes none, and every update check fails closed.

The keys are added by RIP-238 (Stage) and RIP-134 (Prod), copied from the public halves of the keys
that sign Riparian's RA Code feeds. Only public keys belong here.
