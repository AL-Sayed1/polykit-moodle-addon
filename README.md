# PolyKit Moodle Addon

Official Moodle LMS integration for **PolyKit 4.1+**, built strictly against PolyKit's general-purpose LMS addon APIs.

## What it provides
- **Coursework Hub view** (`Courses`, `Assignments`, `Quizzes`, `Grades`, `Announcements`, `Inbox`) with shared `hub` extension tabs for campus addons.
- **Coursework data provider** (`api.coursework.registerProvider`) feeding Today widgets, Calendar, Spotlight, Study Hub Overview Exam Radar, AI widget scopes, and Kip.
- **Remote file source** (`api.fileSources.register`) backing PolyKit's `OfflineVault`, `DownloadManager`, and linked note materials (`kind: 'remote', provider: 'moodle'`).
- **Study Hub Quiz Importer** (`api.study.addImportSource` + `api.surfaces.addAction`) adding **Pull Quiz** / **Pull Quizzes** into Study Hub and importing 15 Moodle question types.
- **Scheduled alerts** (`api.notifier.addSource`) for Moodle assignments and quizzes.
- **Read-only MCP tools**: `polykit_moodle_courses`, `polykit_moodle_assignments`, `polykit_moodle_materials`, `polykit_moodle_assessments`.

## Development & Tests
```bash
npm test
```

## License
GPL-3.0-only. Moodle is a registered trademark of Moodle Pty Ltd; this addon is not affiliated with or endorsed by Moodle.
