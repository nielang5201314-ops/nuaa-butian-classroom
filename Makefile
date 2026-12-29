.PHONY: all test typecheck web app dmg win clean

all: app

typecheck:
	cd web && npm run typecheck

test:
	cd web && npm test

web:
	cd web && npm run build

app:
	./scripts/build_app.sh

dmg:
	./scripts/build_dmg.sh

win:
	./scripts/build_windows.sh

clean:
	rm -rf build web/dist "补天云课堂.app" "云翼课堂.app" "飞天云课堂.app" "补天云课堂-v1.0-Setup-win64.exe" "补天云课堂-v1.0-Portable-win64.zip"
