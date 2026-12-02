OUT := Finder-fzf-Search.alfredworkflow

.PHONY: build clean

build:
	make clean;
	cd ./alfred/src && zip -r ../$(OUT) . -x "*.DS_Store" -x ".*" -x ".*/"

clean:
	rm -f $(OUT)
