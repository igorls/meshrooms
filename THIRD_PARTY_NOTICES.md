# Third-party notices

The root MIT license covers Meshrooms source and its agent skill. Dependencies retain their own licenses.

| Component | Version | License / notice |
| --- | --- | --- |
| Angular (core, common, platform-browser, router, forms) | 22.3.0 | [MIT](LICENSES/angular.txt) |
| Angular CDK and Angular Aria | 22.3.0 | [MIT](LICENSES/angular.txt) |
| RxJS | 7.8.2 | [Apache License 2.0](LICENSES/rxjs.txt) |
| tslib | 2.9.1 | [0BSD](LICENSES/tslib.txt) |
| TanStack Virtual (virtual-core, angular-virtual) | 3.19.13, 6.1.14 | [MIT](LICENSES/tanstack-virtual.txt) |
| @angular-translation-service/core | 0.4.0 | [MIT](LICENSES/angular-translation-service.txt) |
| Manrope variable font | package 5.3.0 | [SIL Open Font License 1.1](LICENSES/manrope.txt) |
| WormDB Windows library | pinned in native/wormdb.lock.json | [MIT for the distributed binary](LICENSES/wormdb.txt) |
| MeshGuard native dependency | pinned in native/wormdb.lock.json | [MIT](LICENSES/meshguard.txt) |
| Zig standard library | 0.16.0 | [MIT](LICENSES/zig.txt) |
| MinGW runtime support shipped with Zig | Zig 0.16.0 distribution | [Component notices](LICENSES/mingw.txt) |
| Bun, bundled in local runtime packages unless `--external-bun` | 1.4.5 | [Upstream notices](LICENSES/bun.txt), including linked libraries |

WormDB [source](https://github.com/igorls/wormdb) and its distributed native library are MIT licensed. The native lockfile records the exact source and dependency inputs for this revision; retain the accompanying license when distributing the binary.

A runtime package built with `--external-bun` leaves Bun out; get the pinned executable archive from [Bun's upstream release](https://github.com/oven-sh/bun/releases/tag/bun-v1.4.5) and verify its SHA-256. Bun's [source and build instructions](https://github.com/oven-sh/bun/tree/bun-v1.4.5) and retained upstream notice describe its linked dependencies and relinking procedure.

Development tools are installed through the lockfile and retain their upstream licenses. Standalone skill archives contain no runtime binaries.
