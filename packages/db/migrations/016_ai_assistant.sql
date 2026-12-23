-- 016: Rock内AIアシスタント用のモデルと専用LiteLLM仮想キー。仮想キーの平文・トークンはサーバー側でAES-256-GCM暗号化し、画面には末尾4文字だけ返す。
ALTER TABLE rock.ai_gateway_settings
  ADD COLUMN assistant_model text CHECK (assistant_model IS NULL OR char_length(assistant_model) BETWEEN 1 AND 128),
  ADD COLUMN assistant_key_cipher text,
  ADD COLUMN assistant_key_token_cipher text,
  ADD COLUMN assistant_key_last4 text,
  ADD COLUMN assistant_key_alias text CHECK (assistant_key_alias IS NULL OR char_length(assistant_key_alias) BETWEEN 1 AND 60),
  ADD COLUMN assistant_key_created_at timestamptz,
  ADD COLUMN assistant_updated_by uuid REFERENCES rock.app_user (id),
  ADD COLUMN assistant_updated_at timestamptz;
