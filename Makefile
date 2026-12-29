.PHONY: all test typecheck web app clean

all: app

typecheck:
	cd web && npm run typecheck

test:
	cd web && npm test

web:
	cd web && npm run build

app:
	./scripts/build_app.sh

clean:
	rm -rf build web/dist "补天云课堂.app" "云翼课堂.app" "飞天云课堂.app"
