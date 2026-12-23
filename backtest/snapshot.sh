#!/bin/sh
# Rebuilds mainnet state at checkpoint ledger 61,340,287 (just before the YieldBlox
# attack) from Stellar's public history archive. Downloads ~4.3 GB of buckets once
# (cached by the Stellar CLI). Extra addresses: pass the pool's oracle adapter etc.
set -e
cd "$(dirname "$0")"
stellar snapshot create --network mainnet \
  --archive-url https://history.stellar.org/prd/core-live/core_live_001 \
  --ledger 61340287 \
  --address CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS \
  --address CBLV4ATSIWU67CFSQU2NVRKINQIKUZ2ODSZBUJTJ43VJVRSBTZYOPNUR \
  --address CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75 \
  --address CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA \
  --address CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN \
  --address CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M \
  --address CBKGPWGKSKZF52CFHMTRR23TBWTPMRDIYZ4O2P5VS65BMHYH4DXMCJZC \
  "$@" \
  --out yieldblox-61340287.json
