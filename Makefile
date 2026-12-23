ALFRED_SRC := alfred/src
ALFRED_OUT := alfred/Finder-fzf-Search.alfredworkflow
EXT_DIR := raycast

.PHONY: alfred-build alfred-clean raycast-dialog-smoke

alfred-build: alfred-clean
	cd $(ALFRED_SRC) && zip -r ../$(notdir $(ALFRED_OUT)) . -x "*.DS_Store" -x ".*" -x ".*/"

alfred-clean:
	rm -f $(ALFRED_OUT)

# Local-only: opens a real NSOpenPanel for manual dialog smoke testing.
# An explicit target wins over the raycast-% pattern below.
raycast-dialog-smoke:
	osascript -e 'choose file'

# raycast-<target> runs <target> in the extension dir (raycast-check, raycast-test, ...).
raycast-%:
	$(MAKE) -C "$(EXT_DIR)" $*
