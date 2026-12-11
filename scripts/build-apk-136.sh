#!/bin/bash
# Build the 1.1.36 release APK. Run detached; writes to /workspace/apk-136.log.
set -x
cd /workspace/azolve || exit 1

/opt/gradle-8.7/bin/gradle --stop >/dev/null 2>&1
pkill -9 -f GradleDaemon 2>/dev/null
sleep 1

export APP_URL=https://azolve-chat.onrender.com
export ANDROID_HOME=/workspace/android-sdk
export ANDROID_SDK_ROOT=/workspace/android-sdk

bash scripts/build-android.sh --no-daemon
RC=$?
echo "BUILD_EXIT=$RC"
ls -l outputs/*.apk 2>/dev/null
exit $RC
