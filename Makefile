.PHONY: all test test-macos test-local-server test-win-logic typecheck web app dmg win clean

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

web:
	cd web && npm run build

app:
	./scripts/build_app.sh

dmg:
	./scripts/build_dmg.sh

win:
	./scripts/build_windows.sh

clean:
	rm -rf build web/dist "补天云课堂.app" "云翼课堂.app" "飞天云课堂.app" 补天云课堂-v*-Setup-win64.exe 补天云课堂-v*-Portable-win64.zip
