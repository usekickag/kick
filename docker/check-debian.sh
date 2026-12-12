#!/bin/sh
set -eu

check_version() {
  installed=$(dpkg-query -W -f='${Version}' "$1")
  printf '%s %s\n' "$1" "$installed"
  if ! dpkg --compare-versions "$installed" ge "$2"; then
    echo "$1 requires $2 or later ($3)" >&2
    exit 1
  fi
}

# Debian 13 security fixes required even when a scanner rates them below high.
for package in libc6 libc-bin; do
  check_version "$package" '2.41-12+deb13u6' DSA-6693-1
done
for package in openssl libssl3t64 openssl-provider-legacy; do
  check_version "$package" '3.5.10-1~deb13u1' DSA-6682-1
done
check_version libzstd1 '1.5.7+dfsg-1+deb13u1' DSA-6657-1
check_version zlib1g '1:1.3.dfsg+really1.3.1-1+deb13u1' DSA-6613-1
