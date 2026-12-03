# Robodoo r+ (Firefox extension)

Adds an **R+** button next to **Submit review** in GitHub's
"Finish your review" dialog. One click writes `@robodoo r+` in the review
body (appended if you already typed something), selects **Approve** and
submits.

## Install

Temporary (until Firefox restarts): `about:debugging#/runtime/this-firefox`
→ *Load Temporary Add-on…* → pick `manifest.json`.

Permanent: release Firefox only installs signed add-ons, so sign it as an
unlisted add-on with your AMO API keys
(https://addons.mozilla.org/developers/addon/api/key/):

    npx web-ext sign --channel=unlisted --api-key=... --api-secret=...

then install the generated `.xpi` from `web-ext-artifacts/`.
(Alternatively, on Developer Edition / Nightly set
`xpinstall.signatures.required` to `false` and install a zip of this folder.)
