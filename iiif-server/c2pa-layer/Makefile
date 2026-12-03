
build-C2PASigningLayer:
	bun install --no-cache --frozen-lockfile
	mkdir -p $(ARTIFACTS_DIR)/nodejs/node_modules/@nulib
	C2PA_VERSION=$(bun list | grep @contentauth/c2pa-node | cut -d '@' -f 3) ; \
	npm install --prefix $(ARTIFACTS_DIR)/nodejs --omit=dev @contentauth/c2pa-node@${C2PA_VERSION}
	mv $(ARTIFACTS_DIR)/nodejs/node_modules/@contentauth/c2pa-node/dist/index.node $(ARTIFACTS_DIR)/index.node
	cp -r ./node_modules/@nulib/iiif-c2pa-signer $(ARTIFACTS_DIR)/nodejs/node_modules/@nulib/iiif-c2pa-signer