define CONFIG_JSON
{
	"module": "@nulib/iiif-c2pa-signer",
	"config": {
		"secret": "$${env:C2PA_SECRET}",
		"c2paNodePath": "/opt/index.node"
	}
}
endef
export CONFIG_JSON

config:
	mkdir -p $(ARTIFACTS_DIR)/serverless-iiif/hooks
	printf '%s\n' "$$CONFIG_JSON" > $(ARTIFACTS_DIR)/serverless-iiif/hooks/01-c2pa.json

build-C2PASigningLayer: config
	bun install --no-cache --frozen-lockfile
	mkdir -p $(ARTIFACTS_DIR)/nodejs/node_modules/@nulib
	C2PA_VERSION=$(bun list | grep @contentauth/c2pa-node | cut -d '@' -f 3) ; \
	npm install --prefix $(ARTIFACTS_DIR)/nodejs --omit=dev @contentauth/c2pa-node@${C2PA_VERSION}
	mv $(ARTIFACTS_DIR)/nodejs/node_modules/@contentauth/c2pa-node/dist/index.node $(ARTIFACTS_DIR)/index.node
	cp -r ./node_modules/@nulib/iiif-c2pa-signer $(ARTIFACTS_DIR)/nodejs/node_modules/@nulib/iiif-c2pa-signer
