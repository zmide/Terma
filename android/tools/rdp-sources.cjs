"use strict";

// Build inputs are pinned independently of the host's OpenSSL and Node runtime.
module.exports = Object.freeze({
  freerdp: {
    directory:"freerdp-3.34.2", archive:"freerdp-3.34.2.tar.gz",
    url:"https://github.com/FreeRDP/FreeRDP/releases/download/3.34.2/freerdp-3.34.2.tar.gz",
    sha256:"190007b45a08cccc9a46cd1f792e7e67680a2c545398a3a9a3e99b142e64ba94"
  },
  openssl: {
    directory:"openssl-4.0.1", archive:"openssl-4.0.1.tar.gz",
    url:"https://github.com/openssl/openssl/releases/download/openssl-4.0.1/openssl-4.0.1.tar.gz",
    sha256:"2db3f3a0d6ea4b59e1f094ace2c8cd536dffb87cdc39084c5afa1e6f7f37dd09"
  },
  perl: [
    ["Locale-Maketext-Simple-0.21", "J/JE/JESSE", "b009ff51f4fb108d19961a523e99b4373ccf958d37ca35bf1583215908dca9a9"],
    ["ExtUtils-MakeMaker-7.78", "B/BI/BINGOS", "43b33c20f8d82dba7cc48f8cd702f8fc9811e9d07880886dfd31b7077bd4a3a6"],
    ["Pod-Usage-2.05", "M/MA/MAREKR", "100c27908757c56ebfeca8b7bf15a9867e449df663ff013de3855d183dfbea30"],
    ["podlators-v6.1.1", "R/RR/RRA", "709a7dc4a2259683eb2f89e085ec70cf743710d950510e489ec6ddca3eb80c68"],
    ["Pod-Simple-3.48", "K/KH/KHW", "3297cf3c078de9d8297942423ec6ab59e85e30dfb38b782242699e386727c63a"],
    ["Pod-Escapes-1.07", "N/NE/NEILB", "dbf7c827984951fb248907f940fd8f19f2696bc5545c0a15287e0fbe56a52308"]
  ].map(([directory, author, sha256]) => ({
    directory, archive:directory + ".tar.gz", sha256,
    url:`https://cpan.metacpan.org/authors/id/${author}/${directory}.tar.gz`
  }))
});
