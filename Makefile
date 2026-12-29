ALFRED_SRC := src
ALFRED_OUT := Finder-fzf-Search.alfredworkflow

.PHONY: alfred-build alfred-clean raycast-dialog-smoke

alfred-build: alfred-clean
	cd $(ALFRED_SRC) && zip -ry ../$(notdir $(ALFRED_OUT)) . -x "*.DS_Store" -x ".*" -x ".*/"

alfred-clean:
	rm -f $(ALFRED_OUT)