#!/usr/bin/env bash
# Правит сгенерированный проект android/: разрешения, версия, иконки.
# Запускается из android-app/ после «npx cap add android». Версия — $1, номер сборки — $2.
set -euo pipefail
VER="${1:-0.1.0}"; CODE="${2:-1}"
M=android/app/src/main/AndroidManifest.xml
G=android/app/build.gradle

# Разрешения: звонки, камера, уведомления, звук, фоновая работа звонка
python3 - "$M" <<'PY'
import sys,re
p=sys.argv[1]; s=open(p,encoding='utf-8').read()
perms=["RECORD_AUDIO","MODIFY_AUDIO_SETTINGS","CAMERA","POST_NOTIFICATIONS","ACCESS_NETWORK_STATE","WAKE_LOCK","BLUETOOTH_CONNECT"]
add="".join(f'    <uses-permission android:name="android.permission.{x}" />\n' for x in perms if x not in s)
add+='    <uses-feature android:name="android.hardware.camera" android:required="false" />\n'
add+='    <uses-feature android:name="android.hardware.microphone" android:required="false" />\n'
s=s.replace("</manifest>",add+"</manifest>")
open(p,"w",encoding="utf-8").write(s)
PY

# Версия
sed -i "s/versionCode [0-9]*/versionCode $CODE/; s/versionName \"[^\"]*\"/versionName \"$VER\"/" "$G"

# Иконки (обычная квадратная со скруглением, без адаптивной)
R=android/app/src/main/res
rm -rf "$R"/mipmap-anydpi-v26
for d in mdpi:48 hdpi:72 xhdpi:96 xxhdpi:144 xxxhdpi:192; do
  n="${d%%:*}"; s="${d##*:}"
  mkdir -p "$R/mipmap-$n"
  convert icon.png -resize ${s}x${s} "$R/mipmap-$n/ic_launcher.png"
  cp "$R/mipmap-$n/ic_launcher.png" "$R/mipmap-$n/ic_launcher_round.png"
  rm -f "$R/mipmap-$n/ic_launcher_foreground.png"
done
echo "patched: версия $VER ($CODE)"
