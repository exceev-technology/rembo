import 'package:flutter_test/flutter_test.dart';
import 'package:rembo/core/data/chat_history.dart';
import 'package:rembo/core/data/local_store.dart';

void main() {
  test(
    'history restores separate threads and drafts for one account only',
    () async {
      final files = <String, LocalStore>{};
      Future<LocalStore> store(String account) async =>
          files.putIfAbsent(account, MemoryStore.new);

      final first = ChatHistory(store: store);
      await first.open('account-a', persist: true);
      final taxi = first.active!;
      first.append(
        taxi,
        message: 'Taxi',
        reply: 'Combien ?',
        draft: {'supplier': 'Taxi'},
      );
      first.start();
      final meal = first.active!;
      first.append(
        meal,
        message: 'Repas',
        reply: 'Pour quel client ?',
        draft: {'supplier': 'Repas'},
      );
      first.select(taxi);
      // A new open waits for the writes already queued by the old account.
      await first.open('account-b', persist: true);
      expect(first.threads, isEmpty);
      first.dispose();

      final restored = ChatHistory(store: store);
      addTearDown(restored.dispose);
      await restored.open('account-a', persist: true);
      expect(restored.active?.id, taxi.id);
      expect(restored.active?.draft?['supplier'], 'Taxi');
      restored.select(
        restored.threads.firstWhere((thread) => thread.id == meal.id),
      );
      expect(restored.active?.turns.first['body'], 'Repas');
      expect(restored.active?.draft?['supplier'], 'Repas');
    },
  );
}
