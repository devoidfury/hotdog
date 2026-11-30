// tab, CRLF, non-ASCII UTF-8 and a mid-text BOM are all sanctioned
export const cols	= 4;
export const word = "café em — dog 🐶";
export const esc = "a\u0000b";  // six source chars, no NUL
export const bomMidText = "x﻿y";  // BOM handling is itself under test
