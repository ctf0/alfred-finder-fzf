ALFRED_SRC := src
ALFRED_OUT := Finder-fzf-Search.alfredworkflow

.PHONY: build clean

build: alfred-clean
	cd $(ALFRED_SRC) && zip -ry ../$(notdir $(ALFRED_OUT)) . -x "*.DS_Store" -x ".*" -x ".*/"

clean:
	rm -f $(ALFRED_OUT)
