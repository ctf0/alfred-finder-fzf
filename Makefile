ALFRED_SRC := alfred/src
ALFRED_OUT := alfred/Finder-fzf-Search.alfredworkflow
EXT_DIR := raycast

# Local binaries of the extension; `make raycast-install` comes first.
RAY_BIN := node_modules/.bin
# Keep in sync with TEST_DIRS in raycast/Makefile.
RAYCAST_TEST_DIRS := __tests__
# FAST=1 skips the build in raycast-check.
FAST ?=

.PHONY: alfred-build alfred-clean raycast-dialog-smoke \
	raycast-install raycast-dev raycast-import raycast-build raycast-fmt raycast-fmt-check \
	raycast-typecheck raycast-lint raycast-lint-store raycast-test raycast-check raycast-clean

alfred-build: alfred-clean
	cd $(ALFRED_SRC) && zip -r ../$(notdir $(ALFRED_OUT)) . -x "*.DS_Store" -x ".*" -x ".*/"

alfred-clean:
	rm -f $(ALFRED_OUT)

# Local-only: opens a real NSOpenPanel for manual dialog smoke testing.
raycast-dialog-smoke:
	osascript -e 'choose file'

# Raycast targets run from the repo root.
# install (npm ci plus the git hooks path) and import (builds into Raycast, polling the log) have longer shell
# logic in raycast/.raycast-kit/raycast.mk, so they delegate to raycast/Makefile.
raycast-install:
	$(MAKE) -C $(EXT_DIR) install

raycast-import:
	$(MAKE) -C $(EXT_DIR) import

raycast-dev:
	cd $(EXT_DIR) && $(RAY_BIN)/ray develop

# Compile check that leaves the installed copy alone.
raycast-build:
	cd $(EXT_DIR) && $(RAY_BIN)/ray build -e dist -o .raycast-build

raycast-fmt:
	cd $(EXT_DIR) && $(RAY_BIN)/prettier --write .

raycast-fmt-check:
	cd $(EXT_DIR) && $(RAY_BIN)/prettier --check .

raycast-typecheck:
	cd $(EXT_DIR) && $(RAY_BIN)/tsc --noEmit

raycast-lint:
	cd $(EXT_DIR) && $(RAY_BIN)/eslint .

# Full Store check. Run it before publishing.
raycast-lint-store:
	cd $(EXT_DIR) && $(RAY_BIN)/ray lint

raycast-test:
	@cd $(EXT_DIR) && files=$$(find $(RAYCAST_TEST_DIRS) -name '*.test.ts' 2>/dev/null | sort); \
	if [ -z "$$files" ]; then echo "raycast-test: no *.test.ts files under $(RAYCAST_TEST_DIRS)" >&2; exit 1; fi; \
	$(RAY_BIN)/tsx --test $$files

raycast-check: raycast-fmt-check raycast-typecheck raycast-lint raycast-test $(if $(FAST),,raycast-build)

raycast-clean:
	cd $(EXT_DIR) && rm -rf node_modules .raycast-build
