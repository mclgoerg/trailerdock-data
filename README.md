# trailerdock-data

A daily-built, public id map for [TrailerDock](https://github.com/mclgoerg/trailerdock) and anyone else who needs to
get from an IMDb id to other catalogue ids. It contains identifiers only (CC0 / Unlicense data): no trailer URLs, no
titles, no metadata.

## Download

```
https://github.com/mclgoerg/trailerdock-data/releases/latest/download/idmap.tsv.gz
```

Also in every release: `manifest.json` (schema version, build time, sources, per-column counts, row count, sha256,
attribution) and `diff.json` (IMDb ids added or removed since the previous release).

**Please don't hammer the query service: download this file instead.** Wikidata's SPARQL services (QLever and
Wikimedia's query-next) are free community resources with strict quotas.

## Format

Gzipped TSV, UTF-8, one header line, rows sorted by IMDb id, byte-for-byte deterministic for equal input. An empty cell
means no id. A cell can hold several ids separated by `,` (Wikidata may list more than one).

| Column | Source |
|---|---|
| `imdb` | IMDb title id (`tt…`), Wikidata P345 |
| `type` | `movie`, `series`, `both` or `unknown`, derived from which columns are set |
| `apple_movie`, `apple_show` | Apple TV movie / show id (P9586 / P9751) |
| `allocine`, `allocine_series` | AlloCiné film / series id (P1265 / P1267) |
| `mubi` | MUBI film id (P7299) |
| `itunes` | iTunes movie id (P6398) |
| `comingsoon`, `comingsoon_series` | ComingSoon.it film / series id (P7132 / P11871) |
| `filmweb` | Filmweb id (P5032) |
| `tmdb_movie`, `tmdb_tv` | TMDB movie / tv id (P4947 / P4983, plus the Wikidata-Fetcher CSVs) |
| `tvdb` | TVDB id (Wikidata-Fetcher CSVs) |
| `tvmaze` | TVmaze id (Wikidata-Fetcher CSVs) |
| `original_language` | Original language of the work as an ISO 639-1 code (P364 -> the language item's P218). Several codes (a bilingual work) are separated by `,` in alphabetical order, not by importance. Not an id: it never adds a row of its own, and languages without a 639-1 code are left empty. Added without a schema change (readers find columns by name) |

Only best-rank Wikidata values are used and every id is checked against a pattern. Older readers ignore columns they do not know.

## Cadence and safety

Built daily by GitHub Actions, scheduled for 02:17 UTC (GitHub may start it hours late).

- **`latest`** is a rolling release and the stable download URL. Its files and its title ("built YYYY-MM-DD") are
  replaced every day. GitHub keeps showing the date the release was first created, so check the title or `built_at` in
  `manifest.json` to see how fresh it is.
- **Dated releases** (`idmap-YYYY-MM-DD`) are kept for 14 days.
- **Safety:** a build is refused when a column falls below 80 % of the previous release or the total below 90 %. If a
  source property cannot be fetched, the build still publishes with that column carried over from the previous release
  and `manifest.json` says so (`partial: true`, `carried_over_columns`).

GitHub stops scheduled workflows of a public repository after 60 days without a commit. The build therefore adds an empty
"Keepalive" commit when the last commit is older than 30 days; those commits carry no data.

## Build it yourself

```
node scripts/build-idmap.mjs --out dist --prev prev
```

Node 22+, no dependencies. It paces queries 30 s apart and honours `Retry-After`.

## Attribution and licence

Identifier data from Wikidata (CC0 1.0), merged with the Wikidata-Fetcher CSVs (Unlicense), queried through QLever and
Wikimedia's query service. Data: CC0-1.0. Scripts: MIT. See `LICENSE` and `NOTICE`.
