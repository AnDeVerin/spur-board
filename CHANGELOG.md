# Changelog

Notable changes in each spur-board release, newest first. A breaking change lists what changed and how to migrate the config under **BREAKING CHANGES**; the versioning policy is in [CONTRIBUTING.md](CONTRIBUTING.md#versions-and-the-changelog). Releases before this file, and any release not listed here, are on the [GitHub releases page](https://github.com/AnDeVerin/spur-board/releases).

## [2.9.5](https://github.com/AnDeVerin/spur-board/compare/v2.9.4...v2.9.5) (2026-12-29)

### Bug Fixes

* **core:** [#1188](https://github.com/AnDeVerin/spur-board/issues/1188) hold a return's block ring on the dispatcher's own decision ([#1190](https://github.com/AnDeVerin/spur-board/issues/1190)) ([2727b77](https://github.com/AnDeVerin/spur-board/commit/2727b77eb0c07848dfddb03dd5a04381fad5b9ca))

## [2.9.4](https://github.com/AnDeVerin/spur-board/compare/v2.9.3...v2.9.4) (2026-12-28)

### Bug Fixes

* **core:** [#1177](https://github.com/AnDeVerin/spur-board/issues/1177) hold a return's block ring until its Dev turn opens ([#1184](https://github.com/AnDeVerin/spur-board/issues/1184)) ([c84b434](https://github.com/AnDeVerin/spur-board/commit/c84b43496681fca65947f25d866fcd15ed58b0c4))

## [2.9.3](https://github.com/AnDeVerin/spur-board/compare/v2.9.2...v2.9.3) (2026-12-28)

### Bug Fixes

* **adapters:** [#1178](https://github.com/AnDeVerin/spur-board/issues/1178) keep the Spur auth failure text stable across retries ([#1182](https://github.com/AnDeVerin/spur-board/issues/1182)) ([7a1bd03](https://github.com/AnDeVerin/spur-board/commit/7a1bd032f2b939c7bb6d39085caf9a5e83c5b52d))

## [2.9.2](https://github.com/AnDeVerin/spur-board/compare/v2.9.1...v2.9.2) (2026-12-28)

### Bug Fixes

* **core:** [#1179](https://github.com/AnDeVerin/spur-board/issues/1179) name the session sources the Done wait waits for ([#1181](https://github.com/AnDeVerin/spur-board/issues/1181)) ([5739db7](https://github.com/AnDeVerin/spur-board/commit/5739db7e589816c6cd5056f53ae22a81707b3b97))

## [2.9.1](https://github.com/AnDeVerin/spur-board/compare/v2.9.0...v2.9.1) (2026-12-26)

### Bug Fixes

* **core:** [#1171](https://github.com/AnDeVerin/spur-board/issues/1171) ring the worker once for a return to Dev ([#1173](https://github.com/AnDeVerin/spur-board/issues/1173)) ([595f6ed](https://github.com/AnDeVerin/spur-board/commit/595f6ed90f92a81bc7a3f5bd7b72012c5df046f8))

## [2.9.0](https://github.com/AnDeVerin/spur-board/compare/v2.8.0...v2.9.0) (2026-12-26)

### Features

* **web:** [#1169](https://github.com/AnDeVerin/spur-board/issues/1169) show a pending submit on the board card ([#1170](https://github.com/AnDeVerin/spur-board/issues/1170)) ([2d160b1](https://github.com/AnDeVerin/spur-board/commit/2d160b1c4effb7fad6b78ae8a5159f7b0a7510a7))

## [2.8.0](https://github.com/AnDeVerin/spur-board/compare/v2.7.0...v2.8.0) (2026-12-25)

### Features

* **web:** [#1172](https://github.com/AnDeVerin/spur-board/issues/1172) always show a session provider's button and box ([#1174](https://github.com/AnDeVerin/spur-board/issues/1174)) ([f807ae4](https://github.com/AnDeVerin/spur-board/commit/f807ae4dd419804bc24fd92e1a832d111b776dfd))

## [2.7.0](https://github.com/AnDeVerin/spur-board/compare/v2.6.2...v2.7.0) (2026-12-25)

### Features

* **core:** [#1167](https://github.com/AnDeVerin/spur-board/issues/1167) show the column notice recipient in config get and columns describe ([#1168](https://github.com/AnDeVerin/spur-board/issues/1168)) ([f126633](https://github.com/AnDeVerin/spur-board/commit/f126633ec3788383fafbf6f51d9f67cf88daf642))

## [2.6.2](https://github.com/AnDeVerin/spur-board/compare/v2.6.1...v2.6.2) (2026-12-25)

### Bug Fixes

* **core:** [#1163](https://github.com/AnDeVerin/spur-board/issues/1163) find a task by a full GitHub key in any letter case ([#1166](https://github.com/AnDeVerin/spur-board/issues/1166)) ([4f9b4be](https://github.com/AnDeVerin/spur-board/commit/4f9b4be47c0b63b97e66f5acf0f44700e7c66578))

## [2.6.1](https://github.com/AnDeVerin/spur-board/compare/v2.6.0...v2.6.1) (2026-12-25)

### Bug Fixes

* **core:** [#1146](https://github.com/AnDeVerin/spur-board/issues/1146) hold a ring to a provider session by the state of its latest poll ([#1153](https://github.com/AnDeVerin/spur-board/issues/1153)) ([7aa5057](https://github.com/AnDeVerin/spur-board/commit/7aa5057d61959ba878395a0a4be7eb807e326999))
* **core:** [#1159](https://github.com/AnDeVerin/spur-board/issues/1159) return the board task for a GitHub key in another letter case on task add ([#1161](https://github.com/AnDeVerin/spur-board/issues/1161)) ([66c3d55](https://github.com/AnDeVerin/spur-board/commit/66c3d55514673442788596a21c7dda869f75525f))

## [2.6.0](https://github.com/AnDeVerin/spur-board/compare/v2.5.1...v2.6.0) (2026-12-25)

### Features

* **core:** [#1155](https://github.com/AnDeVerin/spur-board/issues/1155) notify a curator when a task is ready to start or done with its worker gone ([#1160](https://github.com/AnDeVerin/spur-board/issues/1160)) ([2386afb](https://github.com/AnDeVerin/spur-board/commit/2386afb64cbc8bd50400301f7069993807a71f45))

## [2.5.1](https://github.com/AnDeVerin/spur-board/compare/v2.5.0...v2.5.1) (2026-12-25)

### Bug Fixes

* **core:** [#1157](https://github.com/AnDeVerin/spur-board/issues/1157) match a board-worker link to its GitHub task in any letter case ([#1158](https://github.com/AnDeVerin/spur-board/issues/1158)) ([e9b7a26](https://github.com/AnDeVerin/spur-board/commit/e9b7a264ae9a161e346ceb95c6115643a3d6b9aa))

## [2.5.0](https://github.com/AnDeVerin/spur-board/compare/v2.4.0...v2.5.0) (2026-12-25)

### Features

* **cli:** [#1127](https://github.com/AnDeVerin/spur-board/issues/1127) run the client checks in board doctor without config.yaml ([#1154](https://github.com/AnDeVerin/spur-board/issues/1154)) ([f3b5094](https://github.com/AnDeVerin/spur-board/commit/f3b5094d377d9e9464847377d7dc3c1fb9f4c940))

## [2.4.0](https://github.com/AnDeVerin/spur-board/compare/v2.3.0...v2.4.0) (2026-12-25)

### Features

* **core:** [#1147](https://github.com/AnDeVerin/spur-board/issues/1147) add each project's operatorGithubLogin to board config get; update CLI and MCP clients with the daemon ([#1156](https://github.com/AnDeVerin/spur-board/issues/1156)) ([8a1f17f](https://github.com/AnDeVerin/spur-board/commit/8a1f17f4552e671774e4a83625a67e84ea26471c))

## [2.3.0](https://github.com/AnDeVerin/spur-board/compare/v2.2.3...v2.3.0) (2026-12-24)

### Features

* **cli:** [#1135](https://github.com/AnDeVerin/spur-board/issues/1135) add board version and name the side to update in the catalog warning ([#1145](https://github.com/AnDeVerin/spur-board/issues/1145)) ([88e3c4b](https://github.com/AnDeVerin/spur-board/commit/88e3c4ba41f2fe5072a211874e9cb0d8b736ad3a))

## [2.2.3](https://github.com/AnDeVerin/spur-board/compare/v2.2.2...v2.2.3) (2026-12-24)

### Bug Fixes

* **cli:** [#1128](https://github.com/AnDeVerin/spur-board/issues/1128) take the skills install lock without the flock binary ([#1144](https://github.com/AnDeVerin/spur-board/issues/1144)) ([fc06913](https://github.com/AnDeVerin/spur-board/commit/fc0691366f5040fff1647c0a991b69b4a5a44616))

## [2.2.2](https://github.com/AnDeVerin/spur-board/compare/v2.2.1...v2.2.2) (2026-12-24)

### Bug Fixes

* **core:** [#1012](https://github.com/AnDeVerin/spur-board/issues/1012) accept a just-pushed head pending while GitHub still shows the stored head ([#1137](https://github.com/AnDeVerin/spur-board/issues/1137)) ([62b29ea](https://github.com/AnDeVerin/spur-board/commit/62b29ea45927939b4229774f6f74015fe6dcd748))

## [2.2.1](https://github.com/AnDeVerin/spur-board/compare/v2.2.0...v2.2.1) (2026-12-24)

### Bug Fixes

* **core:** [#1132](https://github.com/AnDeVerin/spur-board/issues/1132) ring a new worker after an exhausted doorbell series ([#1139](https://github.com/AnDeVerin/spur-board/issues/1139)) ([53bfdd9](https://github.com/AnDeVerin/spur-board/commit/53bfdd9732136b5e3b75d31521b282a16f1cef4f))

## [2.2.0](https://github.com/AnDeVerin/spur-board/compare/v2.1.0...v2.2.0) (2026-12-24)

### Features

* **daemon:** [#1134](https://github.com/AnDeVerin/spur-board/issues/1134) name the board release on every session provider request ([#1140](https://github.com/AnDeVerin/spur-board/issues/1140)) ([219f2ed](https://github.com/AnDeVerin/spur-board/commit/219f2ed6b7eff247a6c8fcb3f9e44e55e3303f6f))

## [2.1.0](https://github.com/AnDeVerin/spur-board/compare/v2.0.1...v2.1.0) (2026-12-24)

### Features

* **core:** [#1113](https://github.com/AnDeVerin/spur-board/issues/1113) add a listener for agents on another machine ([#1130](https://github.com/AnDeVerin/spur-board/issues/1130)) ([78205ea](https://github.com/AnDeVerin/spur-board/commit/78205ea0e01ac988970f96ec8bc7c48df95b989c))

## [2.0.1](https://github.com/AnDeVerin/spur-board/compare/v2.0.0...v2.0.1) (2026-12-24)

### Bug Fixes

* **daemon:** [#1121](https://github.com/AnDeVerin/spur-board/issues/1121) tell a refused provider token from a missing key in doctor ([#1123](https://github.com/AnDeVerin/spur-board/issues/1123)) ([0777274](https://github.com/AnDeVerin/spur-board/commit/07772748b1d38724189d1fd412e91c67ea4ce7f7))

## [2.0.0](https://github.com/AnDeVerin/spur-board/compare/v1.46.0...v2.0.0) (2026-12-24)

### ⚠ BREAKING CHANGES

* **core:** #1112 authenticate session providers, key each ring and check their contract (#1120)

### Features

* **core:** [#1112](https://github.com/AnDeVerin/spur-board/issues/1112) authenticate session providers, key each ring and check their contract ([#1120](https://github.com/AnDeVerin/spur-board/issues/1120)) ([3d1b74d](https://github.com/AnDeVerin/spur-board/commit/3d1b74dd3074efed25ef4505d000234dc23d3d38))

## [1.46.0](https://github.com/AnDeVerin/spur-board/compare/v1.45.0...v1.46.0) (2026-12-23)

### Features

* **core:** [#1111](https://github.com/AnDeVerin/spur-board/issues/1111) a blind session source holds only what uses it ([#1119](https://github.com/AnDeVerin/spur-board/issues/1119)) ([4dcdac6](https://github.com/AnDeVerin/spur-board/commit/4dcdac67f20cf8557850bac07aa250a0945a8bfb))

## [1.45.0](https://github.com/AnDeVerin/spur-board/compare/v1.44.0...v1.45.0) (2026-12-23)

### Features

* **core:** [#1110](https://github.com/AnDeVerin/spur-board/issues/1110) read sessions from more than one source ([#1116](https://github.com/AnDeVerin/spur-board/issues/1116)) ([3f58179](https://github.com/AnDeVerin/spur-board/commit/3f581795ea92ab61fa42545001c96bdadc98ae35))

## [1.44.0](https://github.com/AnDeVerin/spur-board/compare/v1.43.0...v1.44.0) (2026-12-23)

### Features

* **core:** [#1104](https://github.com/AnDeVerin/spur-board/issues/1104) serve integrations on a trusted network bind, with limits ([#1114](https://github.com/AnDeVerin/spur-board/issues/1114)) ([e4f699e](https://github.com/AnDeVerin/spur-board/commit/e4f699e9c7b389f31b98b76b8061bdc6a0c4608e))

## [1.43.0](https://github.com/AnDeVerin/spur-board/compare/v1.42.0...v1.43.0) (2026-12-22)

### Features

* **core:** [#1102](https://github.com/AnDeVerin/spur-board/issues/1102) read-only integration token on its own loopback listener ([#1106](https://github.com/AnDeVerin/spur-board/issues/1106)) ([d7a2f73](https://github.com/AnDeVerin/spur-board/commit/d7a2f73bcf7ca7409989e14ab41f93259daaac42))

## [1.42.0](https://github.com/AnDeVerin/spur-board/compare/v1.41.2...v1.42.0) (2026-12-22)

### Features

* **core:** [#1101](https://github.com/AnDeVerin/spur-board/issues/1101) return the stored pull request facts of a task from task.get ([#1105](https://github.com/AnDeVerin/spur-board/issues/1105)) ([c2dbeb3](https://github.com/AnDeVerin/spur-board/commit/c2dbeb3713070b09fde0685a6cc3e6ea60dc5f89))

## [1.41.2](https://github.com/AnDeVerin/spur-board/compare/v1.41.1...v1.41.2) (2026-12-21)

### Bug Fixes

* **core:** [#1096](https://github.com/AnDeVerin/spur-board/issues/1096) name the mode that closes a block when board unblock picks a wrong one ([#1097](https://github.com/AnDeVerin/spur-board/issues/1097)) ([52fb992](https://github.com/AnDeVerin/spur-board/commit/52fb992d6b195469b508ad8dde47585fecb324b5))

## [1.41.1](https://github.com/AnDeVerin/spur-board/compare/v1.41.0...v1.41.1) (2026-12-20)

### Bug Fixes

* **core:** [#1092](https://github.com/AnDeVerin/spur-board/issues/1092) count a skipped required check as passed; resubmit the same head if it sent a task to Dev ([#1093](https://github.com/AnDeVerin/spur-board/issues/1093)) ([20312e5](https://github.com/AnDeVerin/spur-board/commit/20312e585f86cef774f42eb4bf495c11f3d56b8b))

## [1.41.0](https://github.com/AnDeVerin/spur-board/compare/v1.40.0...v1.41.0) (2026-12-19)

### Features

* **web:** [#1088](https://github.com/AnDeVerin/spur-board/issues/1088) show on each task comment whether its addressee has read it ([#1091](https://github.com/AnDeVerin/spur-board/issues/1091)) ([5e5670a](https://github.com/AnDeVerin/spur-board/commit/5e5670aacd191bd3fb48ab50f779c97195f655bc))

## [1.40.0](https://github.com/AnDeVerin/spur-board/compare/v1.39.0...v1.40.0) (2026-12-19)

### Features

* **web:** [#1087](https://github.com/AnDeVerin/spur-board/issues/1087) show the newest blocks and comments first with the comment form on top ([#1089](https://github.com/AnDeVerin/spur-board/issues/1089)) ([fd79a18](https://github.com/AnDeVerin/spur-board/commit/fd79a185c8a7e24fb99a7b3fd2056e4c03af1ff0))

## [1.39.0](https://github.com/AnDeVerin/spur-board/compare/v1.38.0...v1.39.0) (2026-12-17)

### Features

* **core:** [#1085](https://github.com/AnDeVerin/spur-board/issues/1085) watch the task's pull request from a hold and ring on a person's reply ([#1086](https://github.com/AnDeVerin/spur-board/issues/1086)) ([e07ac06](https://github.com/AnDeVerin/spur-board/commit/e07ac0636ae4e8738a76834b09bd380050e95a6a))

## [1.38.0](https://github.com/AnDeVerin/spur-board/compare/v1.37.0...v1.38.0) (2026-12-15)

### Features

* **core:** [#1066](https://github.com/AnDeVerin/spur-board/issues/1066) watch the tracker ticket from a hold and ring the agent on a new comment ([#1083](https://github.com/AnDeVerin/spur-board/issues/1083)) ([60a8ef1](https://github.com/AnDeVerin/spur-board/commit/60a8ef18ebdf76249ffcfca22290f010d96b94fc))

## [1.37.0](https://github.com/AnDeVerin/spur-board/compare/v1.36.0...v1.37.0) (2026-12-14)

### Features

* **core:** [#1067](https://github.com/AnDeVerin/spur-board/issues/1067) remind the operator of each open hold once a period ([#1082](https://github.com/AnDeVerin/spur-board/issues/1082)) ([2712c6e](https://github.com/AnDeVerin/spur-board/commit/2712c6e9321e80d444bd39649690b5420253f36e))

## [1.36.0](https://github.com/AnDeVerin/spur-board/compare/v1.35.0...v1.36.0) (2026-12-14)

### Features

* **core:** [#1064](https://github.com/AnDeVerin/spur-board/issues/1064) hold a task while it waits for an outside answer ([#1069](https://github.com/AnDeVerin/spur-board/issues/1069)) ([ab56aae](https://github.com/AnDeVerin/spur-board/commit/ab56aae631570954486d7a3bf34b5b5fd2575f69))

## [1.35.0](https://github.com/AnDeVerin/spur-board/compare/v1.34.0...v1.35.0) (2026-12-14)

### Features

* **cli:** [#1076](https://github.com/AnDeVerin/spur-board/issues/1076) refuse a direct update from a release older than 1.34.0 ([#1077](https://github.com/AnDeVerin/spur-board/issues/1077)) ([abb7d65](https://github.com/AnDeVerin/spur-board/commit/abb7d65e01cef15e5a10f7f9cfa956e4c1553c15))

## [1.34.0](https://github.com/AnDeVerin/spur-board/compare/v1.33.0...v1.34.0) (2026-12-13)

### Features

* **cli:** [#1074](https://github.com/AnDeVerin/spur-board/issues/1074) keep a recovery copy of the database before a rollback restores ([#1075](https://github.com/AnDeVerin/spur-board/issues/1075)) ([be12d3b](https://github.com/AnDeVerin/spur-board/commit/be12d3bbf265f7b7e9937a99b6e279488922b068))

## [1.33.0](https://github.com/AnDeVerin/spur-board/compare/v1.32.3...v1.33.0) (2026-12-13)

### Features

* **core:** [#1065](https://github.com/AnDeVerin/spur-board/issues/1065) ring a session that Spur parked for silence ([#1068](https://github.com/AnDeVerin/spur-board/issues/1068)) ([b964571](https://github.com/AnDeVerin/spur-board/commit/b9645714d9a5aca42c36a272be0d9a4c842bdc29))

## [1.32.3](https://github.com/AnDeVerin/spur-board/compare/v1.32.2...v1.32.3) (2026-12-12)

### Bug Fixes

* **adapters:** [#1062](https://github.com/AnDeVerin/spur-board/issues/1062) let a failed optional check follow a newer run ([#1063](https://github.com/AnDeVerin/spur-board/issues/1063)) ([0f44f7d](https://github.com/AnDeVerin/spur-board/commit/0f44f7d30f24c3c8a1813f86c515b352b46f88c5))

## [1.32.2](https://github.com/AnDeVerin/spur-board/compare/v1.32.1...v1.32.2) (2026-12-10)

### Bug Fixes

* **testkit:** [#1058](https://github.com/AnDeVerin/spur-board/issues/1058) bypass the Vite build lock so mutants run again ([#1059](https://github.com/AnDeVerin/spur-board/issues/1059)) ([2eaaaf8](https://github.com/AnDeVerin/spur-board/commit/2eaaaf8dac1817b1f2228de6b0196703fde474ba))

## [1.32.1](https://github.com/AnDeVerin/spur-board/compare/v1.32.0...v1.32.1) (2026-12-09)

### Bug Fixes

* **core:** [#1032](https://github.com/AnDeVerin/spur-board/issues/1032) give turn-wait inbox items the documented action ([#1055](https://github.com/AnDeVerin/spur-board/issues/1055)) ([9a20965](https://github.com/AnDeVerin/spur-board/commit/9a20965a424a777c330a9be65e8bec83ef22ccaa))

## [1.32.0](https://github.com/AnDeVerin/spur-board/compare/v1.31.0...v1.32.0) (2026-12-09)

### Features

* **core:** [#1043](https://github.com/AnDeVerin/spur-board/issues/1043) route system block threads to the feed channel ([#1053](https://github.com/AnDeVerin/spur-board/issues/1053)) ([96e9b3d](https://github.com/AnDeVerin/spur-board/commit/96e9b3dc67dfa3f647c584ed1edc273c8cdca32d))

## [1.31.0](https://github.com/AnDeVerin/spur-board/compare/v1.30.0...v1.31.0) (2026-12-09)

### Features

* **core:** [#1042](https://github.com/AnDeVerin/spur-board/issues/1042) switch off the closing line of a block thread ([#1052](https://github.com/AnDeVerin/spur-board/issues/1052)) ([e33f6cb](https://github.com/AnDeVerin/spur-board/commit/e33f6cb6bbcd1a7d9ee5ec7043b0912b57fc2621))

## [1.30.0](https://github.com/AnDeVerin/spur-board/compare/v1.29.0...v1.30.0) (2026-12-08)

### Features

* **core:** [#1044](https://github.com/AnDeVerin/spur-board/issues/1044) show operator times in digest.tz and durations in units ([#1049](https://github.com/AnDeVerin/spur-board/issues/1049)) ([543ee4a](https://github.com/AnDeVerin/spur-board/commit/543ee4ac21255febfb95fa95929bfb5809f7cf18))

## [1.29.0](https://github.com/AnDeVerin/spur-board/compare/v1.28.0...v1.29.0) (2026-12-08)

### Features

* **core:** [#1041](https://github.com/AnDeVerin/spur-board/issues/1041) switch off the feed mirror of operator-addressed blocks ([#1051](https://github.com/AnDeVerin/spur-board/issues/1051)) ([5395dba](https://github.com/AnDeVerin/spur-board/commit/5395dba5a106a4066c7849a59c8e18c4ee6db7f4))

## [1.28.0](https://github.com/AnDeVerin/spur-board/compare/v1.27.0...v1.28.0) (2026-12-08)

### Features

* **core:** [#1040](https://github.com/AnDeVerin/spur-board/issues/1040) post reviews-flow feed lines to an optional Slack channel ([#1048](https://github.com/AnDeVerin/spur-board/issues/1048)) ([221b6f0](https://github.com/AnDeVerin/spur-board/commit/221b6f05269e758bd71572892219e1177579f6ee))

## [1.27.0](https://github.com/AnDeVerin/spur-board/compare/v1.26.2...v1.27.0) (2026-12-08)

### Features

* **core:** [#1039](https://github.com/AnDeVerin/spur-board/issues/1039) switch informational Slack feed lines off in the config ([#1046](https://github.com/AnDeVerin/spur-board/issues/1046)) ([d909ee6](https://github.com/AnDeVerin/spur-board/commit/d909ee69899174dd82ec09de5fc7e2d6a07747af))

### Bug Fixes

* **core:** [#1024](https://github.com/AnDeVerin/spur-board/issues/1024) count a review the worker answered and resolved as handled by its Dev submit ([#1038](https://github.com/AnDeVerin/spur-board/issues/1038)) ([7cc7d4b](https://github.com/AnDeVerin/spur-board/commit/7cc7d4b36268ccfebb7639387333ecf59104f39a))

## [1.26.2](https://github.com/AnDeVerin/spur-board/compare/v1.26.1...v1.26.2) (2026-12-08)

### Bug Fixes

* **ci:** [#1022](https://github.com/AnDeVerin/spur-board/issues/1022) give Stryker's initial test run a 20-minute limit ([#1035](https://github.com/AnDeVerin/spur-board/issues/1035)) ([04cb464](https://github.com/AnDeVerin/spur-board/commit/04cb464d52aa875c18c8e1ff6d7f4eb4276d6704))

## [1.26.1](https://github.com/AnDeVerin/spur-board/compare/v1.26.0...v1.26.1) (2026-12-07)

### Bug Fixes

* **web:** [#1025](https://github.com/AnDeVerin/spur-board/issues/1025) keep hidden status lines inside the column scrollport ([#1026](https://github.com/AnDeVerin/spur-board/issues/1026)) ([d87ae24](https://github.com/AnDeVerin/spur-board/commit/d87ae244fae352e10f6a61755fb9b9d537f71fe0))

## [1.26.0](https://github.com/AnDeVerin/spur-board/compare/v1.25.0...v1.26.0) (2026-12-05)

### Features

* **contracts:** [#1020](https://github.com/AnDeVerin/spur-board/issues/1020) give one Spur project a role in each board project ([#1021](https://github.com/AnDeVerin/spur-board/issues/1021)) ([b6d780e](https://github.com/AnDeVerin/spur-board/commit/b6d780ef8e9872e2bf269a709fd9b8ced815eda6))

## [1.25.0](https://github.com/AnDeVerin/spur-board/compare/v1.24.0...v1.25.0) (2026-12-05)

### Features

* **adapters:** [#1014](https://github.com/AnDeVerin/spur-board/issues/1014) take only github-issues assigned to tracker.assignee ([#1019](https://github.com/AnDeVerin/spur-board/issues/1019)) ([84ca579](https://github.com/AnDeVerin/spur-board/commit/84ca57926e94dec240a6ab80709eca0a842e3bd4))

## [1.24.0](https://github.com/AnDeVerin/spur-board/compare/v1.23.3...v1.24.0) (2026-12-05)

### Features

* **core:** [#1013](https://github.com/AnDeVerin/spur-board/issues/1013) start the round report feed line with Review and the round number ([#1016](https://github.com/AnDeVerin/spur-board/issues/1016)) ([854bc48](https://github.com/AnDeVerin/spur-board/commit/854bc48617577bf301255a7507ba48418c879568))

## [1.23.3](https://github.com/AnDeVerin/spur-board/compare/v1.23.2...v1.23.3) (2026-12-05)

### Bug Fixes

* **adapters:** [#1011](https://github.com/AnDeVerin/spur-board/issues/1011) let a newer run decide a failed or timed-out required check ([#1018](https://github.com/AnDeVerin/spur-board/issues/1018)) ([6657277](https://github.com/AnDeVerin/spur-board/commit/66572777b36ee5535a7d53809de9c38a5f9db29f))

## [1.23.2](https://github.com/AnDeVerin/spur-board/compare/v1.23.1...v1.23.2) (2026-12-05)

### Bug Fixes

* **stand:** [#1009](https://github.com/AnDeVerin/spur-board/issues/1009) keep seeds and restore-resets clear of the weekly archive slot ([#1010](https://github.com/AnDeVerin/spur-board/issues/1010)) ([d524c57](https://github.com/AnDeVerin/spur-board/commit/d524c5751d5656f73062a3fc07b6d4de3675db5d))

## [1.23.1](https://github.com/AnDeVerin/spur-board/compare/v1.23.0...v1.23.1) (2026-12-04)

### Bug Fixes

* **core:** [#1004](https://github.com/AnDeVerin/spur-board/issues/1004) count a round's reported review that GitHub carried to the new head ([#1007](https://github.com/AnDeVerin/spur-board/issues/1007)) ([806f45d](https://github.com/AnDeVerin/spur-board/commit/806f45d7dcadb1a2b782c0c2a734e5e5667798a2))

## [1.23.0](https://github.com/AnDeVerin/spur-board/compare/v1.22.0...v1.23.0) (2026-12-04)

### Features

* **web:** [#1003](https://github.com/AnDeVerin/spur-board/issues/1003) put draft pull requests last in Author and dim them ([#1006](https://github.com/AnDeVerin/spur-board/issues/1006)) ([75def63](https://github.com/AnDeVerin/spur-board/commit/75def631ba660558d28a5553ffe5c3bffac7e2a7))

## [1.22.0](https://github.com/AnDeVerin/spur-board/compare/v1.21.0...v1.22.0) (2026-12-04)

### Features

* **stand:** [#1001](https://github.com/AnDeVerin/spur-board/issues/1001) merge the base into a fake GitHub pull request ([#1005](https://github.com/AnDeVerin/spur-board/issues/1005)) ([65b6a0c](https://github.com/AnDeVerin/spur-board/commit/65b6a0ca3b8754f288bad9e8c8e1e29339cfd9f9)), closes [#1004](https://github.com/AnDeVerin/spur-board/issues/1004)

## [1.21.0](https://github.com/AnDeVerin/spur-board/compare/v1.20.1...v1.21.0) (2026-12-04)

### Features

* **web:** [#999](https://github.com/AnDeVerin/spur-board/issues/999) link the PR number on a Reviews card and hide empty request sections ([#1000](https://github.com/AnDeVerin/spur-board/issues/1000)) ([b8795a1](https://github.com/AnDeVerin/spur-board/commit/b8795a1b6ca33e793502bb57d3f036cfa0e40ada))

## [1.20.1](https://github.com/AnDeVerin/spur-board/compare/v1.20.0...v1.20.1) (2026-12-04)

### Bug Fixes

* **core:** [#997](https://github.com/AnDeVerin/spur-board/issues/997) match a reported review on GitHub by its id, whatever commit it shows on ([#998](https://github.com/AnDeVerin/spur-board/issues/998)) ([17e6b7c](https://github.com/AnDeVerin/spur-board/commit/17e6b7c37437dc1c3ffecc305c3dddc87b29f0ae))

## [1.20.0](https://github.com/AnDeVerin/spur-board/compare/v1.19.0...v1.20.0) (2026-12-03)

### Features

* **web:** [#965](https://github.com/AnDeVerin/spur-board/issues/965) show a review request in the task view with its facts, rounds, Take over and New round ([#992](https://github.com/AnDeVerin/spur-board/issues/992)) ([c933025](https://github.com/AnDeVerin/spur-board/commit/c93302555304de147e3109659132984925a88173))

## [1.19.0](https://github.com/AnDeVerin/spur-board/compare/v1.18.0...v1.19.0) (2026-12-03)

### Features

* **adapters:** [#993](https://github.com/AnDeVerin/spur-board/issues/993) reuse stored facts of a PR held only for review whatever its checks ([#994](https://github.com/AnDeVerin/spur-board/issues/994)) ([8078303](https://github.com/AnDeVerin/spur-board/commit/8078303c8545e1e40c4e1d4c52fd80ffba7e8002))

## [1.18.0](https://github.com/AnDeVerin/spur-board/compare/v1.17.0...v1.18.0) (2026-12-03)

### Features

* **core:** [#962](https://github.com/AnDeVerin/spur-board/issues/962) raise items, feed lines and history for stalled reviews ([#991](https://github.com/AnDeVerin/spur-board/issues/991)) ([4b7fff4](https://github.com/AnDeVerin/spur-board/commit/4b7fff486f71ad5e6735204b7aa9cd97ea4ccc21))

## [1.17.0](https://github.com/AnDeVerin/spur-board/compare/v1.16.0...v1.17.0) (2026-12-03)

### Features

* **web:** [#964](https://github.com/AnDeVerin/spur-board/issues/964) show the Reviews board with its columns, request cards and figures ([#990](https://github.com/AnDeVerin/spur-board/issues/990)) ([3883d87](https://github.com/AnDeVerin/spur-board/commit/3883d8734450587b96e69cd00a9ab710f239cb2b))

## [1.16.0](https://github.com/AnDeVerin/spur-board/compare/v1.15.0...v1.16.0) (2026-12-02)

### Features

* **core:** [#961](https://github.com/AnDeVerin/spur-board/issues/961) let the operator take a review over and start a round ([#989](https://github.com/AnDeVerin/spur-board/issues/989)) ([24bc24c](https://github.com/AnDeVerin/spur-board/commit/24bc24c53a96e804a995b4f98d9d5f50347795b5))

## [1.15.0](https://github.com/AnDeVerin/spur-board/compare/v1.14.0...v1.15.0) (2026-12-02)

### Features

* **core:** [#960](https://github.com/AnDeVerin/spur-board/issues/960) tell the operator's own review from the agent's and reconcile reports with GitHub ([#988](https://github.com/AnDeVerin/spur-board/issues/988)) ([3142f52](https://github.com/AnDeVerin/spur-board/commit/3142f529124573e61eadbea20163b6fc911006e7))

## [1.14.0](https://github.com/AnDeVerin/spur-board/compare/v1.13.0...v1.14.0) (2026-12-02)

### Features

* **core:** [#981](https://github.com/AnDeVerin/spur-board/issues/981) keep one pull request on one task across the dev and reviews flows ([#986](https://github.com/AnDeVerin/spur-board/issues/986)) ([0dc780a](https://github.com/AnDeVerin/spur-board/commit/0dc780ae2931c769517c2f53ac5ef67ba8eebcde))

## [1.13.0](https://github.com/AnDeVerin/spur-board/compare/v1.12.0...v1.13.0) (2026-12-02)

### Features

* **core:** [#959](https://github.com/AnDeVerin/spur-board/issues/959) report a review round with board report ([#987](https://github.com/AnDeVerin/spur-board/issues/987)) ([820a4fc](https://github.com/AnDeVerin/spur-board/commit/820a4fcaaa4389bcef81e5cc1151b766e278b0ac))

## [1.12.0](https://github.com/AnDeVerin/spur-board/compare/v1.11.0...v1.12.0) (2026-12-02)

### Features

* **core:** [#958](https://github.com/AnDeVerin/spur-board/issues/958) dispatch the reviews flow with an orchestrator turn and its addressees ([#985](https://github.com/AnDeVerin/spur-board/issues/985)) ([d22fcfb](https://github.com/AnDeVerin/spur-board/commit/d22fcfb3e94ab368e68751f3f09cecbd391b48d1))

## [1.11.0](https://github.com/AnDeVerin/spur-board/compare/v1.10.0...v1.11.0) (2026-12-01)

### Features

* **core:** [#983](https://github.com/AnDeVerin/spur-board/issues/983) place a dismissed approval on the head and a withdrawal after only comments ([#984](https://github.com/AnDeVerin/spur-board/issues/984)) ([1c1580d](https://github.com/AnDeVerin/spur-board/commit/1c1580d78b55c959ef08aca5e0328e52007a773b))

## [1.10.0](https://github.com/AnDeVerin/spur-board/compare/v1.9.0...v1.10.0) (2026-12-01)

### Features

* **core:** [#957](https://github.com/AnDeVerin/spur-board/issues/957) place reviews tasks by the round rules and describe the reviews flow ([#982](https://github.com/AnDeVerin/spur-board/issues/982)) ([4d4d852](https://github.com/AnDeVerin/spur-board/commit/4d4d85239d718700785934d4bb4642e6b37957e2))

## [1.9.0](https://github.com/AnDeVerin/spur-board/compare/v1.8.0...v1.9.0) (2026-12-01)

### Features

* **core:** [#956](https://github.com/AnDeVerin/spur-board/issues/956) make a reviews-flow task of each pull request found for review ([#980](https://github.com/AnDeVerin/spur-board/issues/980)) ([0003267](https://github.com/AnDeVerin/spur-board/commit/0003267d664e3ad832622036495c356470942493)), closes [stand-org/board#3](https://github.com/stand-org/board/issues/3)

## [1.8.0](https://github.com/AnDeVerin/spur-board/compare/v1.7.0...v1.8.0) (2026-12-01)

### Features

* **adapters:** [#955](https://github.com/AnDeVerin/spur-board/issues/955) discover pull requests where a review is requested from us ([#979](https://github.com/AnDeVerin/spur-board/issues/979)) ([bdd14e7](https://github.com/AnDeVerin/spur-board/commit/bdd14e77d330bbd449dcd13d3d619b12ccddd201))

## [1.7.0](https://github.com/AnDeVerin/spur-board/compare/v1.6.0...v1.7.0) (2026-11-30)

### Features

* **adapters:** [#954](https://github.com/AnDeVerin/spur-board/issues/954) read review request events and own reviews on reviews-flow repositories ([#975](https://github.com/AnDeVerin/spur-board/issues/975)) ([4d23232](https://github.com/AnDeVerin/spur-board/commit/4d23232af66c956a1c95e9b71ba508d3ea7f4f68))

## [1.6.0](https://github.com/AnDeVerin/spur-board/compare/v1.5.0...v1.6.0) (2026-11-30)

### Features

* **core:** [#968](https://github.com/AnDeVerin/spur-board/issues/968) let repos we do not own skip the default-branch watch and their CI ([#976](https://github.com/AnDeVerin/spur-board/issues/976)) ([b247f71](https://github.com/AnDeVerin/spur-board/commit/b247f715d1fd0b85aa7314055240c7148fa09af6))

## [1.5.0](https://github.com/AnDeVerin/spur-board/compare/v1.4.0...v1.5.0) (2026-11-30)

### Features

* **web:** [#963](https://github.com/AnDeVerin/spur-board/issues/963) show flow tabs in the header and center the search ([#977](https://github.com/AnDeVerin/spur-board/issues/977)) ([f78f0e5](https://github.com/AnDeVerin/spur-board/commit/f78f0e5ed25402b418b61b8d5787fe321ef4775c))

## [1.4.0](https://github.com/AnDeVerin/spur-board/compare/v1.3.0...v1.4.0) (2026-11-30)

### Features

* **core:** [#952](https://github.com/AnDeVerin/spur-board/issues/952) add projects[].flows.reviews and a dispatcher mode per flow ([#974](https://github.com/AnDeVerin/spur-board/issues/974)) ([7a69f46](https://github.com/AnDeVerin/spur-board/commit/7a69f46acc2c8820fcdbd91621a642bc8322397c))

## [1.3.0](https://github.com/AnDeVerin/spur-board/compare/v1.2.0...v1.3.0) (2026-11-30)

### Features

* **core:** [#951](https://github.com/AnDeVerin/spur-board/issues/951) add the task flow and the flow descriptor ([#972](https://github.com/AnDeVerin/spur-board/issues/972)) ([918a22a](https://github.com/AnDeVerin/spur-board/commit/918a22a230d073958b3393169598509c51dc2c8c))

### Bug Fixes

* **lint:** [#969](https://github.com/AnDeVerin/spur-board/issues/969) skip the crashing typescript-eslint rule in record.ts ([#973](https://github.com/AnDeVerin/spur-board/issues/973)) ([805d804](https://github.com/AnDeVerin/spur-board/commit/805d804c8749c2c2e7eca5a8cfa5aa9567850f55))

## [1.2.0](https://github.com/AnDeVerin/spur-board/compare/v1.1.2...v1.2.0) (2026-11-30)

### Features

* **adapters:** [#967](https://github.com/AnDeVerin/spur-board/issues/967) select GitHub issues by author ([#971](https://github.com/AnDeVerin/spur-board/issues/971)) ([f6215dc](https://github.com/AnDeVerin/spur-board/commit/f6215dc9d68d361ffa212aaa71156950e9f65821))

## [1.1.2](https://github.com/AnDeVerin/spur-board/compare/v1.1.1...v1.1.2) (2026-11-28)

### Bug Fixes

* **adapters:** [#938](https://github.com/AnDeVerin/spur-board/issues/938) keep cancelled required checks pending during replacement runs ([#944](https://github.com/AnDeVerin/spur-board/issues/944)) ([7f59d34](https://github.com/AnDeVerin/spur-board/commit/7f59d3417898ee6444b9572c28146cfa866c6cf8))

## [1.1.1](https://github.com/AnDeVerin/spur-board/compare/v1.1.0...v1.1.1) (2026-11-28)

### Bug Fixes

* **cli:** [#939](https://github.com/AnDeVerin/spur-board/issues/939) explain missing inbox comment revisions ([#942](https://github.com/AnDeVerin/spur-board/issues/942)) ([c448b7c](https://github.com/AnDeVerin/spur-board/commit/c448b7cc3ea7c10424d9ed04e16a3013bc9380b8))

## [1.1.0](https://github.com/AnDeVerin/spur-board/compare/v1.0.0...v1.1.0) (2026-11-28)

### Features

* **web:** [#935](https://github.com/AnDeVerin/spur-board/issues/935) show when Slack was last connected ([#940](https://github.com/AnDeVerin/spur-board/issues/940)) ([e58a294](https://github.com/AnDeVerin/spur-board/commit/e58a2940746eab836f209160c979ef24d9c1956c))

## [1.0.0](https://github.com/AnDeVerin/spur-board/compare/v0.171.5...v1.0.0) (2026-11-27)

### ⚠ BREAKING CHANGES

* **release:** 1.0.0 is the first stable release. Existing 0.171.x
installations can upgrade in place with `board update`, keeping their
configuration and stored data. The upgrade applies any pending database
migrations automatically. From this release on, a breaking change to the
config schema, CLI commands and flags, MCP or HTTP operations, error
codes, stored data or bookmarked web routes is a major version and comes
with an upgrade note here.

### Features

* **release:** cut 1.0.0 ([#934](https://github.com/AnDeVerin/spur-board/issues/934)) ([80a5c33](https://github.com/AnDeVerin/spur-board/commit/80a5c3365c62a3989a272d8dfc9132050881a6f0)), closes [#932](https://github.com/AnDeVerin/spur-board/issues/932)

## [0.171.5](https://github.com/AnDeVerin/spur-board/compare/v0.171.4...v0.171.5) (2026-11-27)

### Bug Fixes

* **ds:** [#931](https://github.com/AnDeVerin/spur-board/issues/931) report one HoverMenu open request per hover ([#933](https://github.com/AnDeVerin/spur-board/issues/933)) ([a5b39bd](https://github.com/AnDeVerin/spur-board/commit/a5b39bd03ea0c429c63b365ac53ff7d459552d9f)), closes [#924](https://github.com/AnDeVerin/spur-board/issues/924)

## [0.171.4](https://github.com/AnDeVerin/spur-board/compare/v0.171.3...v0.171.4) (2026-11-27)

### Bug Fixes

* **adapters:** [#926](https://github.com/AnDeVerin/spur-board/issues/926) follow checked default-branch commits ([#930](https://github.com/AnDeVerin/spur-board/issues/930)) ([9ab78c7](https://github.com/AnDeVerin/spur-board/commit/9ab78c79653d8a688fe9a255edba4856edd9d5cd))
* **stand:** [#925](https://github.com/AnDeVerin/spur-board/issues/925) avoid CLI shutdown hangs and stabilize stand tests ([#927](https://github.com/AnDeVerin/spur-board/issues/927)) ([33dbbde](https://github.com/AnDeVerin/spur-board/commit/33dbbde61496fd34cb6b635d6458cd4311b1d6ce))

## [0.171.3](https://github.com/AnDeVerin/spur-board/compare/v0.171.2...v0.171.3) (2026-11-27)

### Bug Fixes

* **core:** [#923](https://github.com/AnDeVerin/spur-board/issues/923) defer worker idle after a merge ([#929](https://github.com/AnDeVerin/spur-board/issues/929)) ([e956209](https://github.com/AnDeVerin/spur-board/commit/e956209084b1f192c9bd60bb67854e4f99f4089f))

## [0.171.2](https://github.com/AnDeVerin/spur-board/compare/v0.171.1...v0.171.2) (2026-11-27)

### Bug Fixes

* **adapters:** [#919](https://github.com/AnDeVerin/spur-board/issues/919) explain stale Spur request timeouts ([#921](https://github.com/AnDeVerin/spur-board/issues/921)) ([22bc75f](https://github.com/AnDeVerin/spur-board/commit/22bc75fc17c00d1fafffb21cd8299bf0713762ab))

## [0.171.1](https://github.com/AnDeVerin/spur-board/compare/v0.171.0...v0.171.1) (2026-11-27)

### Bug Fixes

* **adapters:** [#918](https://github.com/AnDeVerin/spur-board/issues/918) skip local Spur session links ([#920](https://github.com/AnDeVerin/spur-board/issues/920)) ([36c336c](https://github.com/AnDeVerin/spur-board/commit/36c336ca0a4dc3a3dbdf8abe339902042d8ac798))

## [0.171.0](https://github.com/AnDeVerin/spur-board/compare/v0.170.3...v0.171.0) (2026-11-27)

### Features

* **core:** [#910](https://github.com/AnDeVerin/spur-board/issues/910) say what a task waits for in --why and hide disabled columns ([#914](https://github.com/AnDeVerin/spur-board/issues/914)) ([4cce208](https://github.com/AnDeVerin/spur-board/commit/4cce208d7b0e29fb620ccba3125bc80bf74ce060))

## [0.170.3](https://github.com/AnDeVerin/spur-board/compare/v0.170.2...v0.170.3) (2026-11-27)

### Bug Fixes

* **cli:** [#911](https://github.com/AnDeVerin/spur-board/issues/911) point the identity_missing hint to a Spur session without Slack ([#915](https://github.com/AnDeVerin/spur-board/issues/915)) ([961f462](https://github.com/AnDeVerin/spur-board/commit/961f462605aa4d32fee62e4d7d2cda5c3fb6acf0))

## [0.170.2](https://github.com/AnDeVerin/spur-board/compare/v0.170.1...v0.170.2) (2026-11-26)

### Bug Fixes

* **adapters:** [#906](https://github.com/AnDeVerin/spur-board/issues/906) read a skipped required check pending while a newer run of its workflow runs ([#907](https://github.com/AnDeVerin/spur-board/issues/907)) ([a7b6c3e](https://github.com/AnDeVerin/spur-board/commit/a7b6c3ee2b47e6d6c3111ec493f8979f11d66bc4))

## [0.170.1](https://github.com/AnDeVerin/spur-board/compare/v0.170.0...v0.170.1) (2026-11-25)

### Bug Fixes

* **gateway-slack:** [#903](https://github.com/AnDeVerin/spur-board/issues/903) reconnect Socket Mode after every drop and log why it dropped ([#904](https://github.com/AnDeVerin/spur-board/issues/904)) ([e5bb061](https://github.com/AnDeVerin/spur-board/commit/e5bb061ce7064190bb36b29122d4eb74d372a4ba))

## [0.170.0](https://github.com/AnDeVerin/spur-board/compare/v0.169.0...v0.170.0) (2026-11-24)

### Features

* **core:** [#900](https://github.com/AnDeVerin/spur-board/issues/900) submit a turn without a commit on a task with no PR ([#901](https://github.com/AnDeVerin/spur-board/issues/901)) ([3350492](https://github.com/AnDeVerin/spur-board/commit/3350492b7b0be7b4a4341e1cfd63ae15c4554f0c))

## [0.169.0](https://github.com/AnDeVerin/spur-board/compare/v0.168.0...v0.169.0) (2026-11-24)

### Features

* **stand:** [#898](https://github.com/AnDeVerin/spur-board/issues/898) refuse demo commands with external credentials and document where to run the stand ([#899](https://github.com/AnDeVerin/spur-board/issues/899)) ([a0e463e](https://github.com/AnDeVerin/spur-board/commit/a0e463ed3f86a0fdaa84f6d50d7f776c505f0a39))

## [0.168.0](https://github.com/AnDeVerin/spur-board/compare/v0.167.0...v0.168.0) (2026-11-24)

### Features

* **stand:** [#895](https://github.com/AnDeVerin/spur-board/issues/895) add a walkthrough scenario stepped by pnpm stand demo next ([#897](https://github.com/AnDeVerin/spur-board/issues/897)) ([0f10551](https://github.com/AnDeVerin/spur-board/commit/0f105514efe64f14ba9df0dbdadf40ce13a4f2fa))

## [0.167.0](https://github.com/AnDeVerin/spur-board/compare/v0.166.0...v0.167.0) (2026-11-24)

### Features

* **stand:** [#894](https://github.com/AnDeVerin/spur-board/issues/894) add a showcase scenario with every column and state for demos ([#896](https://github.com/AnDeVerin/spur-board/issues/896)) ([57bd31d](https://github.com/AnDeVerin/spur-board/commit/57bd31d888283305e577edb799d81209bc3a9e49))

## [0.166.0](https://github.com/AnDeVerin/spur-board/compare/v0.165.3...v0.166.0) (2026-11-24)

### Features

* **core:** [#891](https://github.com/AnDeVerin/spur-board/issues/891) wait for requested required reviewers instead of an immediate review-rule item ([#893](https://github.com/AnDeVerin/spur-board/issues/893)) ([64131c9](https://github.com/AnDeVerin/spur-board/commit/64131c9508388b229b6d26729fc1dbfb9773ec82))

## [0.165.3](https://github.com/AnDeVerin/spur-board/compare/v0.165.2...v0.165.3) (2026-11-24)

### Bug Fixes

* **ci:** [#842](https://github.com/AnDeVerin/spur-board/issues/842) fix the mutation dry run and shard the weekly run ([#892](https://github.com/AnDeVerin/spur-board/issues/892)) ([3d69b45](https://github.com/AnDeVerin/spur-board/commit/3d69b45380dd09bbe664b39d2d51b140cae1f421))

## [0.165.2](https://github.com/AnDeVerin/spur-board/compare/v0.165.1...v0.165.2) (2026-11-23)

### Bug Fixes

* **adapters:** [#888](https://github.com/AnDeVerin/spur-board/issues/888) cap the spur poll backoff at 60 s ([#890](https://github.com/AnDeVerin/spur-board/issues/890)) ([2b66d9e](https://github.com/AnDeVerin/spur-board/commit/2b66d9ece6a50955cf4025771b180263d245bee9))

## [0.165.1](https://github.com/AnDeVerin/spur-board/compare/v0.165.0...v0.165.1) (2026-11-23)

### Bug Fixes

* **testkit:** [#866](https://github.com/AnDeVerin/spur-board/issues/866) refuse Vitest runs started in a package dir ([#886](https://github.com/AnDeVerin/spur-board/issues/886)) ([4ed056c](https://github.com/AnDeVerin/spur-board/commit/4ed056c4b6265ad5c1e83b60d28abe0ef352a705))

## [0.165.0](https://github.com/AnDeVerin/spur-board/compare/v0.164.4...v0.165.0) (2026-11-23)

### Features

* **web:** [#811](https://github.com/AnDeVerin/spur-board/issues/811) open a project block in a block panel from the inbox ([#881](https://github.com/AnDeVerin/spur-board/issues/881)) ([dfddaa1](https://github.com/AnDeVerin/spur-board/commit/dfddaa1211dcaccfeb1c7b1062f30e932a7bf80f))

### Bug Fixes

* **web:** [#883](https://github.com/AnDeVerin/spur-board/issues/883) accept cross-site top-level navigations to the page ([#885](https://github.com/AnDeVerin/spur-board/issues/885)) ([5c20ec3](https://github.com/AnDeVerin/spur-board/commit/5c20ec3c28fb4dff63dd420a76cce5f42c6e5991))

## [0.164.4](https://github.com/AnDeVerin/spur-board/compare/v0.164.3...v0.164.4) (2026-11-23)

### Bug Fixes

* **web:** [#817](https://github.com/AnDeVerin/spur-board/issues/817) list the folded Backlog closest to Dev first ([#882](https://github.com/AnDeVerin/spur-board/issues/882)) ([0ce2116](https://github.com/AnDeVerin/spur-board/commit/0ce2116f375176382b2f3e73da82c83ccd4619ad))

## [0.164.3](https://github.com/AnDeVerin/spur-board/compare/v0.164.2...v0.164.3) (2026-11-23)

### Bug Fixes

* **web:** [#809](https://github.com/AnDeVerin/spur-board/issues/809) give the warn chip text the attention text token ([#878](https://github.com/AnDeVerin/spur-board/issues/878)) ([97eb403](https://github.com/AnDeVerin/spur-board/commit/97eb403b42d4ed5a6bc8762e8e3fcb6ec13eb1f9))

## [0.164.2](https://github.com/AnDeVerin/spur-board/compare/v0.164.1...v0.164.2) (2026-11-23)

### Bug Fixes

* **deps:** update runtime dependencies ([#868](https://github.com/AnDeVerin/spur-board/issues/868)) ([bdf4fbd](https://github.com/AnDeVerin/spur-board/commit/bdf4fbdb526bba6b5f5dd2341e5a1b07a31196fb))

## Upgrade notes from earlier releases

### 0.58.0

Change a dedicated worker column executor to `role: orchestrator`. For operator execution use the literal `orchestrator: operator`, rather than the name of an operator project. Curator executors remain supported.
