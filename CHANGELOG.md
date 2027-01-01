# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Added
- First Bluesky version, ported from good_bot 0.16.0 for Mastodon.
- Sign in, connect accounts and connect the courier with Bluesky OAuth. The Worker keeps the tokens. They never reach the browser.
- Read-only access that Bluesky enforces per method. A connected account cannot be used to post, like, follow or message.
- Saved custom feeds and trending topics as sources, next to Home, lists, bookmarks, favourites, quotes, tags and watches.
- Muted words, hidden posts, mutes, blocks, content labels and labelers from the Bluesky app apply to everything Dot reads.
- A courier that sends private chats only, and gives the owner a copy before writing to anyone else.

### Fixed
- MCP clients can discover and call Bluesky tools directly on protocol 2026-07-28.
