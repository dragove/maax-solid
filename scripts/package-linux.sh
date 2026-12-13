#!/usr/bin/env bash
# Called from native/ after NSH's runner and our host have both been staged.
set -euo pipefail
cd .nsh/out
dist=../../../dist
mkdir -p "$dist"
work=$(mktemp -d "$dist/.linux.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
name="Maax-$1-linux-x86_64"
image="$work/$name.AppImage"
archive="$work/$name.tar.zst"
test -x Maax/Maax && test -x Maax/maax-host || exit 1
test -s Maax/nsh/bundle.nshc
test -s Maax/io.github.maax.native.png
test -s Maax/io.github.maax.native.desktop
tar -cf - Maax | zstd -q -T0 -9 -o "$archive"

# Static Type 2 runtime: mount the zstd SquashFS in place, no extraction on launch.
runtime=${APPIMAGE_RUNTIME:-"$work/runtime"}
if [[ -z ${APPIMAGE_RUNTIME:-} ]]; then
  curl -fLsS --retry 3 --proto '=https' -o "$runtime" \
    https://github.com/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64
fi
echo "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d  $runtime" | sha256sum --check --quiet

# Keep the executable, its NSH bundle and maax-host together on the mount.
cp -a Maax "$work/AppDir"
ln -s Maax "$work/AppDir/AppRun"
ln -s io.github.maax.native.png "$work/AppDir/.DirIcon"
mksquashfs "$work/AppDir" "$work/root.squashfs" -noappend -all-root -no-xattrs \
  -comp zstd -Xcompression-level 5 -b 128K -no-progress
cat "$runtime" "$work/root.squashfs" > "$image"
chmod 755 "$image"

# Exercise the runtime and check both archives even on CI without /dev/fuse.
(
  cd "$work"
  "./$name.AppImage" --appimage-extract >/dev/null
  test -x squashfs-root/AppRun
  test -x squashfs-root/maax-host
  diff -qr --no-dereference AppDir squashfs-root
  tar --zstd -xf "$name.tar.zst"
  test -x Maax/Maax
  test -x Maax/maax-host
  diff -qr --no-dereference Maax "$OLDPWD/Maax"
)
mv "$archive" "$image" "$dist/"
