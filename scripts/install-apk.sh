#!/system/bin/sh
# SPDX-License-Identifier: MIT
# Guest-side multi-architecture APK / APKM / XAPK / APKS installer for Google TV 13.
# Runs directly inside Android TV (root shell), reading uploaded packages from
# the zero-copy virtio-9p hostshare mount (/data/local/tmp/hostshare).
#
# Supports all 5 ABIs on Google TV 13 x86_64 + libndk_translation:
#   x86_64, x86, arm64-v8a, armeabi-v7a, armeabi

SRC="/data/local/tmp/hostshare/$1"
[ -f "$SRC" ] || { echo "Failure [file not found in hostshare: $1]"; exit 1; }

if [ "$(getprop sys.boot_completed)" != "1" ]; then
	echo "Failure [Google TV is still booting]"
	exit 1
fi

# Prevent Play Protect / Package Verifier from blocking sideloaded APKs
# (fixes INSTALL_FAILED_VERIFICATION_FAILURE: Install not allowed)
settings put global verifier_verify_adb_installs 0 2>/dev/null || true
settings put global package_verifier_enable 0 2>/dev/null || true
settings put secure package_verifier_user_consent -1 2>/dev/null || true
settings put global install_non_market_apps 1 2>/dev/null || true
settings put secure install_non_market_apps 1 2>/dev/null || true

TMPDIR="/data/local/tmp/untv-install-$$"
cleanup() {
	rm -rf "$TMPDIR"
	rm -f "$SRC" 2>/dev/null
}
trap cleanup EXIT

case "$1" in
*.apk|*.APK)
	mkdir -p "$TMPDIR"
	cp "$SRC" "$TMPDIR/app.apk"
	chmod 644 "$TMPDIR/app.apk"
	# -r replace, -g grant runtime permissions, -d allow downgrade, -t allow test packages
	out=$(cmd package install -r -g -d -t "$TMPDIR/app.apk" 2>&1)
	if ! echo "$out" | grep -q "Success"; then
		# Fallback without -t/-d if rejected by package manager
		out2=$(cmd package install -r -g "$TMPDIR/app.apk" 2>&1)
		echo "$out2" | grep -q "Success" && out="$out2"
	fi
	;;
*.apkm|*.APKM|*.xapk|*.XAPK|*.apks|*.APKS)
	mkdir -p "$TMPDIR/bundle"
	if command -v unzip >/dev/null 2>&1; then
		unzip -q -o "$SRC" -d "$TMPDIR/bundle" 2>/dev/null || { echo "Failure [failed to unzip bundle]"; exit 1; }
	elif command -v busybox >/dev/null 2>&1; then
		busybox unzip -q -o "$SRC" -d "$TMPDIR/bundle" 2>/dev/null || { echo "Failure [failed to unzip bundle]"; exit 1; }
	else
		echo "Failure [no unzip binary available in guest]"
		exit 1
	fi

	ALL_APKS=$(find "$TMPDIR/bundle" -type f -name '*.apk' | sort)
	[ -n "$ALL_APKS" ] || { echo "Failure [no .apk files inside bundle]"; exit 1; }

	# Classify ABI splits vs non-ABI splits (base, density, language, features)
	ABI_REGEX='[._-](x86_64|x86|arm64[-_]v8a|armeabi[-_]v7a|armeabi|mips64|mips)\.apk$'
	CHOSEN_ABI=""
	for pat in '[._-]x86_64\.apk$' '[._-]x86\.apk$' '[._-]arm64[-_]v8a\.apk$' '[._-]armeabi[-_]v7a\.apk$' '[._-]armeabi\.apk$'; do
		if echo "$ALL_APKS" | grep -qiE "$pat"; then
			CHOSEN_ABI="$pat"
			break
		fi
	done

	NON_ABI=$(echo "$ALL_APKS" | grep -viE "$ABI_REGEX")
	if [ -n "$CHOSEN_ABI" ]; then
		ABI_MATCH=$(echo "$ALL_APKS" | grep -iE "$CHOSEN_ABI")
		SELECTED=$(printf '%s\n%s\n' "$NON_ABI" "$ABI_MATCH" | sed '/^$/d')
	else
		SELECTED="$ALL_APKS"
	fi

	out=$(cmd package install-create -r -g -d -t 2>&1)
	sid=$(echo "$out" | sed -n 's/.*\[\([0-9][0-9]*\)\].*/\1/p')
	[ -n "$sid" ] || { echo "Failure [install-create failed: $out]"; exit 1; }

	n=0
	IFS='
'
	for apk in $SELECTED; do
		[ -f "$apk" ] || continue
		n=$((n + 1))
		chmod 644 "$apk"
		sz=$(stat -c %s "$apk" 2>/dev/null || wc -c < "$apk")
		bn=$(basename "$apk")
		w=$(cmd package install-write -S "$sz" "$sid" "${n}-${bn}" "$apk" 2>&1)
		case "$w" in
			*Success*) ;;
			*)
				cmd package install-abandon "$sid" >/dev/null 2>&1
				echo "Failure [install-write $bn: $w]"
				exit 1
				;;
		esac
	done
	unset IFS

	out=$(cmd package install-commit "$sid" 2>&1)

	# Copy .xapk OBB game data if present
	if [ -d "$TMPDIR/bundle/Android/obb" ] && echo "$out" | grep -q "Success"; then
		mkdir -p /data/media/0/Android/obb
		cp -r "$TMPDIR/bundle/Android/obb/." /data/media/0/Android/obb/
		chown -R 1023:1023 /data/media/0/Android/obb 2>/dev/null || true
	fi
	;;
*)
	echo "Failure [unsupported package format: $1]"
	exit 1
	;;
esac

echo "$out"
case "$out" in
	*Success*) exit 0 ;;
	*) exit 1 ;;
esac
