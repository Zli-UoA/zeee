provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

# -----------------------------------------------------------------------------
# celld fleet バケット (zeee-fleet)
# -----------------------------------------------------------------------------

# 2026-10-30 に手で作ったバケットを取り込みます。ID は <account_id>/<bucket_name>/<jurisdiction>。
import {
  to = cloudflare_r2_bucket.fleet
  id = "${var.cloudflare_account_id}/zeee-fleet/default"
}

resource "cloudflare_r2_bucket" "fleet" {
  account_id    = var.cloudflare_account_id
  name          = "zeee-fleet"
  location      = "APAC" # API は大文字で返すため、小文字にすると差分（再作成）になります
  storage_class = "Standard"

  # zeee の永続データはこのバケットだけです（celld の CELLD_DURABILITY=bucket の書き込み先）。
  # 削除や再作成（location の変更など）をすると全データが失われるため、destroy を拒否します。
  # bucket lock と期限削除のライフサイクルルールは付けません。ownership や deployment の更新を妨げます。
  lifecycle {
    prevent_destroy = true
  }
}

# R2 がバケット作成時に付けた既定のルール（2026-11-01 時点の設定）をそのまま管理します。
# 完了しなかったマルチパートアップロードを 7 日で破棄するだけで、オブジェクトは消しません。
# provider v5 は lifecycle の import に対応していないため、初回の apply では同じ内容で作成（上書き）します。
resource "cloudflare_r2_bucket_lifecycle" "fleet" {
  account_id  = var.cloudflare_account_id
  bucket_name = cloudflare_r2_bucket.fleet.name

  rules = [
    {
      id      = "Default Multipart Abort Rule"
      enabled = true
      conditions = {
        prefix = ""
      }
      abort_multipart_uploads_transition = {
        condition = {
          max_age = 604800
          type    = "Age"
        }
      }
    }
  ]
}

# -----------------------------------------------------------------------------
# 添付ファイルバケット (zeee-assets)
# -----------------------------------------------------------------------------

# Worker の R2 binding `ATTACHMENTS`（void.config.ts）が読み書きします。公開カスタム
# ドメインや CORS は付けません。ブラウザは zeee.zli.works の認証付き API だけを
# 通り、bucket へ直接アクセスしません。
resource "cloudflare_r2_bucket" "assets" {
  account_id    = var.cloudflare_account_id
  name          = "zeee-assets"
  location      = "APAC"
  storage_class = "Standard"

  # 添付ファイルがすべて失われるため、destroy を拒否します。
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket_lifecycle" "assets" {
  account_id  = var.cloudflare_account_id
  bucket_name = cloudflare_r2_bucket.assets.name

  rules = [
    {
      id      = "Default Multipart Abort Rule"
      enabled = true
      conditions = {
        prefix = ""
      }
      abort_multipart_uploads_transition = {
        condition = {
          max_age = 604800
          type    = "Age"
        }
      }
    }
  ]
}
