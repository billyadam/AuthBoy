# AuthBoy console fonts

The two OpenType fonts are altered outline conversions of Butano's common bitmap
fonts, from the same revision pinned by AuthBoy's `butano` submodule:
`67afc034335e2aa873091c6da20d9568984b8d0b` (21.10.1).

- `authboy-fixed.otf`: `common/graphics/common_fixed_8x16_font.bmp`
- `authboy-body.otf`: `common/graphics/common_variable_8x16_font.bmp`, with advances
  from `common/include/common_variable_8x16_sprite_font.h`

Sources: https://github.com/GValiente/butano/tree/67afc034335e2aa873091c6da20d9568984b8d0b/common

Original bitmap glyphs: Copyright (c) 2020-2026 Gustavo Valiente.
The original zlib license is preserved in `LICENSE.txt`.

These are modified fonts, not original Butano distributions: ASCII glyph fill
pixels become square outline contours, the baked shadow is omitted, the fixed
advance is seven pixels (as in `src/ui.cpp`), and web ascent/descent metrics replace
the 8x16 sprite cell. One pixel is 100 font units, at 1,000 units per em. Caps sit
700 units above the baseline. Space has an advance and no contour. No extra
characters or artwork were added. Both font files are served locally; no font
service or build step is required.

To regenerate after initializing the Butano submodule, install the optional converter
outside the project, then run the checked-in conversion script:

```sh
npm install --prefix /tmp/authboy-font-tools --no-save opentype.js@2.0.0
node web/tools/build-fonts.mjs /tmp/authboy-font-tools/node_modules/opentype.js/dist/opentype.mjs
```

The script reads the two bitmaps and width table from `butano/common/`, writes only the
two `.otf` assets, and does not fetch files. Its optional second argument overrides the
source `common/` directory. OpenType.js is a conversion tool only; it is not shipped
or loaded by the app.
