#!/bin/sh
cd "$(dirname "$0")"
for c in 44 45 46 279 333 344 37 38 39 40 41 42 51 52 189 172 335 254 199 201 200 302 296 175 178 181 184 55 77 88 83 71 207 209 211 217 234 347 348 352 latest; do
  node fetch_forums.js us.forums.blizzard.com en $c 2 22
done
for l in de fr ru es; do node fetch_forums.js eu.forums.blizzard.com $l latest 3 45; done
node fetch_forums.js eu.forums.blizzard.com en latest 2 30
echo DONE
