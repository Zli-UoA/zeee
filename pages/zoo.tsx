import { Button, LayerCard, LinkButton, Text } from '@cloudflare/kumo';
import { Gate } from '../src/components/Gate';
import type { Props } from './zoo.server';

export default function Zoo({ user, linked, enabled, loginUrl }: Props) {
  if (!user)
    return (
      <Gate
        title="Zoo 連携"
        description="Zoo と同じ AuthZ アカウントでログインしてください。"
        action={{ href: loginUrl, label: 'AuthZ でログイン' }}
      />
    );
  return (
    <main className="mx-auto flex min-h-screen max-w-lg items-center p-4">
      <LayerCard className="w-full p-6">
        <div className="flex flex-col gap-4">
          <Text as="h1" variant="heading" size="lg">
            Zoo 連携
          </Text>
          <p className="break-words">
            {user.displayName}（@{user.username}）
          </p>
          {linked ? (
            <>
              <p>
                連携中です。Zoo に戻り、共有先のチャンネルの「ノート」から「Zeee
                から取り込む」を選んでください。
              </p>
              <Text as="p" variant="secondary">
                解除すると、このアカウントからの新たな取り込みと更新が止まります。Zoo
                に共有済みの内容は残ります。再連携すると同期を再開します。
              </Text>
            </>
          ) : (
            <p>
              同じ AuthZ アカウントで Zoo から Zeee
              のページを一覧・検索できるようにします。チャンネルには Zoo
              で選んだページのタイトルと本文だけを共有し、その後の変更も自動で反映します。
            </p>
          )}
          {!enabled && (
            <Text as="p" variant="error">
              現在、Zoo 連携は利用できません。
            </Text>
          )}
          <form method="post" action="/zoo">
            <input type="hidden" name="user" value={user.id} />
            <input type="hidden" name="action" value={linked ? 'disconnect' : 'connect'} />
            <Button
              type="submit"
              disabled={!enabled && !linked}
              variant={linked ? 'secondary' : 'primary'}
              className="w-full"
            >
              {linked ? 'Zoo との連携を解除' : 'Zoo と連携する'}
            </Button>
          </form>
          <LinkButton href="/" variant="ghost">
            Zeee に戻る
          </LinkButton>
        </div>
      </LayerCard>
    </main>
  );
}
