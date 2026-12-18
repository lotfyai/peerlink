# Third-party notices

## Word lists for usernames (`packages/relay/src/blocked-words.ts`)

- [The Big Username Blocklist](https://github.com/marteinn/The-Big-Username-Blocklist), Copyright (c) 2015-2021 Martin Sandström, MIT License.
- [List of Dirty, Naughty, Obscene and Otherwise Bad Words](https://github.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words), LDNOOBW, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Changed: words in plain a-z only, with words added.

## Lists of mail domains that are never an org (`packages/relay/src/org-domains.gen.ts`)

The relay bundles three open lists, each at one pinned commit. `scripts/update-org-domains.mjs` writes the file: it only adds entries, in lower case, sorted, one domain in a line. Changed: the three lists are cleaned and joined into one file; a domain that is in two lists is kept in one.

- [free-email-domains](https://github.com/microlinkhq/free-email-domains) (`domains.json`), Copyright © 2017 Microlink, MIT License. Commit 49a839b7dda963f6019437245941a84bb1a88b37. Public and disposable mail services.
- [disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains) (`disposable_email_blocklist.conf`), [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) (public domain). Commit c08bf2d289b45ef756e28f47f25d0b4ebc0dffe4. Disposable mail.
- [university-domains-list](https://github.com/Hipo/university-domains-list) (`world_universities_and_domains.json`), Copyright (c) 2014-2025 Hipo, MIT License. Commit 90b1067126ef2726fb087b965dae5991a5a9777b. Universities and schools.

MIT License (for the two lists above that name it): Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
