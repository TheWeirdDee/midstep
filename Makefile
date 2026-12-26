# Each target is an npm script under a shorter name. On a computer without make, use `npm run NAME`.
# Nothing here buys, rents or sets up a server. Targets marked (live) use a cluster that you approved in .env.
.PHONY: help check capabilities test-live judge demo judge-full results cleanup-plan cleanup-owned
.DEFAULT_GOAL := help

help: ## Shows this list
	@awk -F ':.*## ' '/^[a-z-]+:.*## /{printf "  %-15s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

check: node_modules ## Secret scan, format, lint, types, build and tests, without a cluster
	@npm run --silent check

capabilities: node_modules ## (live) What the cluster is and what has been shown on it. Reads only
	@npm run --silent capabilities

judge: node_modules ## (live) The whole mechanism without GitHub, then clean-up. REPLAYS=3
	@npm run --silent judge -- --replays $(or $(REPLAYS),3)

test-live: node_modules ## (live) The same, with 30 captures and 5 pairs for the timings
	@npm run --silent test-live

demo: node_modules ## (live) The same, then the failed run stays open in the web app on this computer until Ctrl+C
	@npm run --silent build && npm run --silent demo

judge-full: node_modules ## (live) Checks and replays the newest failed GitHub job. REPLAYS=1
	@npm run --silent judge-full -- --replays $(or $(REPLAYS),1)

results: node_modules ## Writes results/ again from the recorded run
	@npm run --silent results

cleanup-plan: node_modules ## (live) Lists what this installation has on the cluster. Reads only
	@npm run --silent cleanup-plan

cleanup-owned: node_modules ## (live) Deletes exactly that list. CONFIRM=yes
	@npm run --silent cleanup-owned -- $(if $(filter yes,$(CONFIRM)),--yes)

node_modules: package-lock.json
	npm ci --no-audit --no-fund
	@touch node_modules
