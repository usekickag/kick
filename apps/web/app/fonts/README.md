# Kick emoji fonts

Both self-hosted WOFF2 fonts derive from Google's [Noto 3D watch font](https://github.com/googlefonts/noto-emoji/blob/v2026-09-24-unicode18_0/3D/fonts/Noto-3D-watch.ttf)
under the [SIL Open Font License 1.1](../../public/fonts/noto-3d-LICENSE.txt).
The original TTF has SHA-256 `d5934469c144a951d26be9ae7173a702a6231418e18bfb395fbda3683891838c`.

- **Kick Color Emoji** keeps the 34 ppem bitmap strike for inline chat text.
- **Kick Color Reactions** keeps the 55 ppem strike for the four reactions.
  When changing the available reactions, update the subset too.

To regenerate, open the original TTF separately for each font with fontTools
4.69.1 and Brotli. Keep only the corresponding strike in `sbix.strikes`.
For reactions, use `fontTools.subset` with `name_IDs = ["*"]` and Unicode
values U+2764, U+FE0F, U+1F44D, U+1F44E and U+2705. Replace the family name
in the name records, including the space-free PostScript name, and save
with `flavor = "woff2"`. The normal app build uses the checked-in files.
