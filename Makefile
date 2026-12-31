.PHONY: all test test-macos test-local-server test-win-logic test-android typecheck web app dmg win android-debug android-release clean

all: app

typecheck:
	cd web && npm run typecheck

test:
	cd web && npm test

test-macos:
	./scripts/test_macos_storage.sh

test-local-server:
	./scripts/test_local_server.sh

test-win-logic:
	./scripts/test_win_logic.sh

test-android:
	JAVA_HOME="/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home" bash -c 'cd android && ./gradlew :app:testDebugUnitTest'

web:
	cd web && npm run build

app:
	./scripts/build_app.sh

dmg:
	./scripts/build_dmg.sh

win:
	./scripts/build_windows.sh

android-debug:
	./scripts/build_android.sh debug

android-release:
	./scripts/build_android.sh release

clean:
	rm -rf build/.cache web/dist "补天云课堂.app" "云翼课堂.app" "飞天云课堂.app" 补天云课堂-v*-Setup-win64.exe 补天云课堂-v*-Portable-win64.zip
