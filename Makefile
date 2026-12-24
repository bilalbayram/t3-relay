BLOOD ?= $(HOME)/.blood/bin/blood
BIN ?= build/t3-relay
INSTALL_DIR ?= $(HOME)/.local/bin

.PHONY: all check lint test build sync-assets smoke install install-bin install-ext clean

all: check lint test build

sync-assets:
	python3 scripts/sync-assets.py

check:
	$(BLOOD) check

lint:
	$(BLOOD) lint

test:
	$(BLOOD) test

build:
	mkdir -p build
	$(BLOOD) build --release t3_relay.main -o $(BIN)

smoke: build
	node scripts/e2e-smoke.mjs $(BIN)

install-bin: build
	mkdir -p $(INSTALL_DIR)
	cp $(BIN) $(INSTALL_DIR)/.t3-relay.tmp
	chmod 755 $(INSTALL_DIR)/.t3-relay.tmp
	mv -f $(INSTALL_DIR)/.t3-relay.tmp $(INSTALL_DIR)/t3-relay

install-ext: install-bin
	$(INSTALL_DIR)/t3-relay install

install: install-ext

clean:
	rm -rf build
