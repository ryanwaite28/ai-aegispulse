package io.aegispulse.registry.service;

import io.aegispulse.platform.errors.DomainException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.function.Supplier;
import org.springframework.security.crypto.argon2.Argon2PasswordEncoder;
import org.springframework.stereotype.Component;

/**
 * Argon2id with FR-TEN-04 parameters (m = 64 MiB, t = 3, p = 1), PHC string output ({@code
 * $argon2id$v=19$m=65536,t=3,p=1$<salt>$<tag>}, unpadded base64). Verification reads the parameters
 * from the stored hash and compares in constant time.
 *
 * <p>Implementation: Spring Security's {@link Argon2PasswordEncoder} over Bouncy Castle's
 * generator, which allocates the 64 MiB block matrix per call and reuses its work blocks. It
 * replaced password4j 1.8.4 (2026-12-21), which kept a permanent 64 MiB zeroed template on each
 * cached instance, copied it per call and allocated about 384 MiB of short-lived arrays per call.
 * At the registry's 768 MiB limit (256 MiB tenured generation) that left the JVM in full
 * collections under login load: logins up to 24.6 s and a 48 s pool stall, measured on compose.
 * Same heap shape, 20 sequential hashes: password4j 219 ms each and 50 full GCs, Bouncy Castle 132
 * ms each and 9 full GCs. Hashes written by password4j verify unchanged (same PHC format).
 *
 * <p>Each hash or verify holds 64 MiB of heap, so concurrency is bounded: at most {@value
 * #MAX_CONCURRENT} at once (fair queue), and a caller that waits longer than {@value
 * #MAX_WAIT_SECONDS} s gets 429. Without the bound a burst on the unauthenticated
 * client-credentials or login actions exhausts the heap (observed: 8 concurrent verifies OOM a 768
 * MiB registry). The pod's 1 vCPU limit means a second concurrent call adds no throughput.
 */
@Component
public class PasswordHasher {
  static final int MEMORY_KIB = 65_536;
  static final int ITERATIONS = 3;
  static final int PARALLELISM = 1;
  static final int TAG_BYTES = 32;
  static final int SALT_BYTES = 16;
  static final int MAX_CONCURRENT = 1;
  static final long MAX_WAIT_SECONDS = 10;
  private static final Argon2PasswordEncoder ARGON2ID =
      new Argon2PasswordEncoder(SALT_BYTES, TAG_BYTES, PARALLELISM, MEMORY_KIB, ITERATIONS);

  private final Semaphore permits = new Semaphore(MAX_CONCURRENT, true);

  public String hash(String password) {
    return bounded(() -> ARGON2ID.encode(password));
  }

  /** False for a wrong password and for a malformed stored hash. */
  public boolean verify(String password, String phc) {
    return bounded(() -> ARGON2ID.matches(password, phc));
  }

  <T> T bounded(Supplier<T> work) {
    boolean acquired;
    try {
      acquired = permits.tryAcquire(MAX_WAIT_SECONDS, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      acquired = false;
    }
    if (!acquired) {
      throw new DomainException.RateLimited(
          "RATE_LIMITED", "authentication is busy; retry shortly");
    }
    try {
      return work.get();
    } finally {
      permits.release();
    }
  }
}
