# 0.7.0 latest-channel candidate delta

This note binds the attempt-18 real-host acceptance evidence to the final
publication candidate after the `latest` publication-scope changes. It is a
metadata/docs delta proof, not a new real-host run.

## Candidates

| | commit | packed tarball sha256 |
| --- | --- | --- |
| attempt-18 verified candidate | `b5c8ca1f58d6eabb0a5a2d5e436453f5f91d34c6` | `644f57438aaa40b1048a8e0fe9f4d88357cc8710b6a0570d24694da0b151f4cd` |
| final publication candidate | `5b3d461038ecd11076b3bfec90a4482ebcc5243b` | `e26bb07da57d11b2e0e974f09347867e875a578cf3eca1ff2fb53f4a3fec9f5b` |

The attempt-18 tarball was reproduced locally from `b5c8ca1` with the same
sha256, and the final tarball was packed from `5b3d461` on the release
branch.

## Runtime-payload comparison

`diff -qr` over the extracted `package/` trees of the two tarballs reports
exactly three differing files:

- `package/package.json` — description now declares the `0.7.0` Windows
  real-host evidence gap and the experimental GUI surface.
- `package/CHANGELOG.md` — publication-scope note and Windows-lane wording.
- `package/README.md` — `0.7.0` scoped-guarantee and not-proven wording.

Every other packed file is byte-identical, including `dist/`, `host/`,
`vendor/`, `skills/` and `examples/`. No `src/`, host script, vendored
helper, skill, example, build-config or lockfile input changed between the
two commits, so the attempt-18 runtime results carry over to the final
candidate without a repeated real-host matrix.

## Guarantee boundary carried forward

- macOS real-host acceptance remains bound to the candidate through the
  platform record and this delta.
- Windows real-host evidence for the `0.7.0` candidate remains `unverified`
  and is declared in the package description, README, CHANGELOG and the
  platform record.
- The GUI surface remains experimental; unverified ops are not a claim of
  real-host support.
