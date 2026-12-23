# Changelog

## v0.7.4

* Expanded the signed-in Steam account lookup to include Store page configuration, SSR `UserConfig`, legacy page globals, and the readable `steamLoginSecure` cookie.
* Converts Steam's 32-bit AccountID to the correct 64-bit SteamID when needed.
* Adds regression tests for direct IDs, AccountID conversion, cookie parsing, page markup fallback, and safe rejection of missing identity data.


## v0.7.3

* Removed the obsolete `/pointssummary/ajaxgetasyncconfig` webapi-token lookup. Steam Store pages no longer embed that token.
* Moved wishlist, wishlist-count, family membership, shared-library, and wishlist-removal calls to Steam's same-origin `/um/` Unified Messages gateway.
* Added a small Protobuf encoder/decoder for the exact Steam request and response fields used by WishReaper.
* Uses the logged-in Store session cookie automatically; no separate API token is read, stored, or requested.
* Checks HTTP status, redirect state, and Steam's `X-EResult` header before trusting a response.
* Added regression tests for 64-bit SteamIDs, wishlist data, family owners, exclusions, and the new API transport.


## v0.7.2

* Replaced direct response `.json()` calls with a safe JSON reader for Steam API, session-token, and wishlist-removal requests.
* Detects HTML login/home pages, redirects, empty responses, and malformed JSON. Shows which Steam request failed instead of a raw JSON parsing exception.
* Avoids exposing response bodies or session tokens in error messages.


Changes to the WishReaper userscript. Releases distributed from the [official GitHub Gist](https://gist.github.com/NoahBK/555e821c91b5cdc4fa1a9b3cf5f6f1ce).

## v0.7.1

* Removed the prefilled AppID from the optional diagnostic field.
* Kept full wishlist discovery independent from the diagnostic input.
* Improved matching regression tests to guard against hardcoded game-specific matching.
* Restored Gist-based installation and update metadata in the repository copy.

## v0.7.0

* Reworked wishlist scanning to retrieve the complete wishlist from Steam instead of only rendered page rows.
* Added count verification to detect incomplete wishlist responses.
* Improved Steam Families checks, including owned, shareable, and excluded entries.
* Added an optional AppID diagnostic field and manual AppID entry support.
* Kept every removal behind explicit selection and confirmation.
* Added pre-removal account and wishlist checks plus post-removal verification.
* Added Node tests and GitHub Actions for syntax and matching checks.

## v0.6.0

* Earlier Gist-based release with DOM-based wishlist discovery.
* Included manual AppID input and controlled removal.
* Large wishlists could have missing matches because only loaded page rows were scanned.

## Release process

1. Update and test the userscript in the repository.
2. Increment its `@version` for script changes.
3. Publish the updated file to the existing Gist.
4. Keep `@downloadURL` and `@updateURL` pointing to the unpinned Gist raw file in both copies.
5. Verify the installed version and automatic update behavior from a browser.

The GitHub repository and Gist are not automatically synchronized.
