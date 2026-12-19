# Drag Race S19 pool

A hockey-pool style prediction game for RuPaul's Drag Race season 19.

- `index.html`: the page, served by GitHub Pages.
- `api/index.mjs`: reference copy of the API (AWS Lambda in ca-central-1, CloudFormation stack `drag-race-pool-api`, DynamoDB table `drag-race-pool`). The deployed copy is the CommonJS version inline in the stack. The admin key lives only in the function's environment.

Scoring: exact spot 3, one off 1, each correct top 3 queen 5, winner 10, porkchop 5.
