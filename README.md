# Drag Race S19 pool

A hockey-pool style prediction game for RuPaul's Drag Race season 19.

- `index.html`: the page, served by GitHub Pages.
- `api/index.js`: the API (AWS Lambda in ca-central-1, CloudFormation stack `drag-race-pool-api`, DynamoDB table `drag-race-pool`). The admin key lives only in the function's environment.

Scoring: season picks (exact spot 3, one off 1, each correct top 3 queen 5, winner 10, porkchop 5); each episode (wins the week 2, goes home 2); finale (Miss Congeniality 3).
