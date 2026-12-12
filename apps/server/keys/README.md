# Release public keys

`stage.pub` and `prod.pub` hold the ECDSA P-256 SubjectPublicKeyInfo PEM public keys that `t3
update`, the pinned service runtime and the SSH runtime bootstrap trust to verify `SHA256SUMS.sig`
on a Riparian RA Code feed, in the format of `internal/releasekeys/` in `RiparianAi/riparian`.

`SHA256SUMS.sig` is the base64 ASN.1 DER ECDSA SHA-256 signature over the exact `SHA256SUMS` bytes,
so it verifies offline with:

```sh
tr -d '\r\n ' < SHA256SUMS.sig | openssl base64 -d -A > SHA256SUMS.sig.bin
openssl dgst -sha256 -verify stage.pub -signature SHA256SUMS.sig.bin SHA256SUMS
```

`scripts/lib/riparian-update-config.ts` bakes the keys for `RIPARIAN_KEY_SET` (`stage` by default)
into the server and desktop builds. A release build (`RIPARIAN_RELEASE=1`) needs at least one key
and refuses `RIPARIAN_RELEASE_PUBLIC_KEY`; any other build takes that variable's PEM keys if set, or
bakes none and fails closed.

The keys are added by RIP-238 (Stage) and RIP-134 (Prod). Only public keys belong here.
