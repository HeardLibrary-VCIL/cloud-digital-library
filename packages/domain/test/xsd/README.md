# MODS 3.8 schemas (test fixtures)

Byte-for-byte copies of the schemas the domain tests validate generated MODS against. They are
used only by tests (`test/support.ts`) and by the `@cdl/importers` converters' XSD check
(`packages/importers/src/luna/xsd.ts`), and are never bundled into a deployed artifact.

| File           | Source URL (fetched 2026-10-08)                              | SHA-256                                                            |
| -------------- | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| `mods-3-8.xsd` | https://www.loc.gov/standards/mods/v3/mods-3-8.xsd           | `ded45d61d3378d4bed750d8f80633bb0b37e1883afd3a106eef6225c54737a18` |
| `xlink.xsd`    | http://www.loc.gov/standards/xlink/xlink.xsd (METS XLink v2) | `f1f5bb6003165cdd8f6c1fcc32f8fd1f965e1681010f3b9806d9460bcffa8a3c` |
| `xml.xsd`      | https://www.loc.gov/mods/xml.xsd (the W3C `xml:` namespace)  | `8ef35874d6947cfd6dc2de1667ac9b70cdee666c3571dd05cfcc7881576f73ae` |

`mods-3-8.xsd` imports the other two by absolute loc.gov URL. xmllint-wasm does no network IO,
so `test/support.ts` rewrites those two `schemaLocation` values to the local file names in
memory; the files on disk stay unmodified. Licensing is recorded in
[THIRD_PARTY_LICENSES.md](../../../../THIRD_PARTY_LICENSES.md).
