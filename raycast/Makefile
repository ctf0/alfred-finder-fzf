# Extension Makefile. Edit the variables; never edit .raycast-kit/ (sync overwrites it).
# Targets: see raycast-kit/README.md. Set variables BEFORE the includes.

# Directories searched for *.test.ts. Empty (`TEST_DIRS :=`) means "no JS tests".
TEST_DIRS := __tests__

# Swift package, relative to this directory. Empty means no Swift.
SWIFT_PKG :=
# SWIFT_PRODUCT := name       # release binary to copy after swift-build
# SWIFT_DEST := path/to/name  # where to copy it

KIT_DIR := .raycast-kit
include $(KIT_DIR)/raycast.mk
include $(KIT_DIR)/swift.mk
