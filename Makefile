ALFRED_SRC := alfred/src
ALFRED_OUT := alfred/Finder-fzf-Search.alfredworkflow
RAYCAST_DIR := raycast

.PHONY: alfred-build alfred-clean raycast-install raycast-dev raycast-test raycast-typecheck raycast-build raycast-check raycast-fmt raycast-dialog-smoke

alfred-build: alfred-clean
	cd $(ALFRED_SRC) && zip -r ../$(notdir $(ALFRED_OUT)) . -x "*.DS_Store" -x ".*" -x ".*/"

alfred-clean:
	rm -f $(ALFRED_OUT)

raycast-install:
	cd $(RAYCAST_DIR) && npm install

raycast-dev: raycast-install
	cd $(RAYCAST_DIR) && npm run dev

raycast-test: raycast-install
	cd $(RAYCAST_DIR) && npm test

raycast-typecheck: raycast-install
	cd $(RAYCAST_DIR) && npm run typecheck

raycast-build: raycast-install
	cd $(RAYCAST_DIR) && npm run build

raycast-check: raycast-test raycast-typecheck
	cd $(RAYCAST_DIR) && npm run fmt:check

raycast-fmt: raycast-install
	cd $(RAYCAST_DIR) && npm run fmt

# Local-only: opens a real NSOpenPanel for manual dialog smoke testing.
raycast-dialog-smoke:
	osascript -e 'choose file'
