#!/bin/sh
# Builds the guest: a 32-bit Alpine root filesystem with Node, Python and Pi.
# Runs as root on x86-64 Linux, normally inside the container that
# scripts/build-vm.mjs starts. Usage: build-rootfs.sh <out-dir>
set -eu

ALPINE=${ALPINE:-v3.23}
PI_VERSION=${PI_VERSION:-1.11.0}
MIRROR=${MIRROR:-https://dl-cdn.alpinelinux.org/alpine}
DISK_MB=${DISK_MB:-400}

here=$(cd "$(dirname "$0")" && pwd)
out=$(mkdir -p "$1" && cd "$1" && pwd)
work=$(mktemp -d)
root=$work/root
trap 'rm -rf "$work"' EXIT

repo="$MIRROR/$ALPINE"
if command -v apk >/dev/null; then
  apk=apk
else
  pkg=$(curl -fsS "$repo/main/x86_64/" | grep -oE 'apk-tools-static-[0-9][^"]*\.apk' | head -1)
  curl -fsS "$repo/main/x86_64/$pkg" | tar xz -C "$work" sbin/apk.static 2>/dev/null
  apk=$work/sbin/apk.static
fi

# Verify packages with Alpine's own x86 signing keys, from the signed keys package.
mkdir -p "$root/etc/apk/keys"
if [ -d /usr/share/apk/keys/x86 ]; then
  cp -L /usr/share/apk/keys/x86/* "$root/etc/apk/keys/"
else
  pkg=$(curl -fsS "$repo/main/x86_64/" | grep -oE 'alpine-keys-[0-9][^"]*\.apk' | head -1)
  mkdir "$work/keys"
  curl -fsS "$repo/main/x86_64/$pkg" | tar xz -C "$work/keys" 2>/dev/null
  cp -L "$work"/keys/usr/share/apk/keys/x86/* "$root/etc/apk/keys/"
fi

# shellcheck disable=SC2046
"$apk" -X "$repo/main" -X "$repo/community" --arch x86 -U --no-cache \
  --root "$root" --initdb add $(cat "$here/packages.txt") linux-virt mkinitfs

# The kernel and initramfs are only needed to take the snapshot, so they stay
# out of the disk image. So do the modules: everything needed is loaded by then.
kver=$(ls "$root/lib/modules")
echo 'features="base ext4 scsi"' > "$root/etc/mkinitfs/mkinitfs.conf"
chroot "$root" /sbin/mkinitfs -o /boot/initramfs "$kver"
cp "$root/boot/vmlinuz-virt" "$out/vmlinuz"
cp "$root/boot/initramfs" "$out/initramfs"
"$apk" --root "$root" --no-network del linux-virt mkinitfs
rm -rf "$root/boot" "$root/lib/modules" "$root/usr/lib/modules" "$root/var/cache/apk"

npm install --prefix "$root/opt/pi" --omit=dev --ignore-scripts --no-audit --no-fund \
  --cpu=ia32 --os=linux --libc=musl "@earendil-works/pi-coding-agent@$PI_VERSION"
find "$root/opt/pi" \( -name '*.map' -o -name '*.d.ts' -o -name '*.png' \) -delete
rm -rf "$root"/opt/pi/node_modules/@earendil-works/pi-coding-agent/examples

cp -R "$here/overlay/." "$root/"
chown -R 0:0 "$root"
chmod 755 "$root"/usr/local/bin/* "$root/etc/rcS" "$root/opt/bridge.py"
ln -sf /opt/pi/node_modules/.bin/pi "$root/usr/local/bin/pi"
mkdir -p "$root/workspace"
echo sandbox > "$root/etc/hostname"

rm -f "$out/disk.img"
truncate -s "${DISK_MB}M" "$out/disk.img"
mkfs.ext4 -q -F -m 0 -O ^has_journal -L root -d "$root" "$out/disk.img"
chmod 644 "$out"/*
