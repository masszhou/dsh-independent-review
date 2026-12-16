"""Linux-only command boundary. Always launched by absolute path with python -IS."""
import ctypes as c
import errno
import os
import resource
import signal
import struct
import sys

libc = c.CDLL(None, use_errno=True)


def checked(code):
    if code < 0:
        raise OSError(c.get_errno(), "isolation prerequisite failed")
    return code


def landlock(tree, repo, manifest, temp):
    # Linux UAPI on x86_64 and aarch64. ABI 3 adds truncate mediation.
    if os.uname().machine not in ("x86_64", "aarch64") or os.getuid() == 0:
        raise RuntimeError("unsupported runtime")
    call = libc.syscall
    abi = checked(call(444, 0, 0, 1))
    if abi < 3:
        raise RuntimeError("Landlock ABI 3 required")
    rights = (1 << 15) - 1
    rules = checked(call(444, struct.pack("=Q", rights), 8, 0))
    read = 1 | 4 | 8  # execute, read file, read dir
    writable = rights & ~((1 << 6) | (1 << 11))  # no device nodes

    def grant(name, access):
        fd = os.open(name, os.O_PATH | os.O_CLOEXEC)
        try:
            checked(call(445, rules, 1, struct.pack("=Qi", access, fd), 0))
        finally:
            os.close(fd)

    for name in ("/usr/bin", "/usr/lib", "/usr/local/bin", "/usr/local/lib", "/usr/share"):
        grant(name, read)
    for name in ("/lib64", "/usr/lib64"):
        if os.path.isdir(name):
            grant(name, read)
    grant("/etc/ld.so.cache", 4)
    grant("/dev/null", 6)
    grant("/dev/urandom", 4)
    grant(repo, 4 | 8)
    grant(manifest, 4)
    grant(tree, writable)
    grant(temp, writable)
    checked(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    checked(call(446, rules, 0))
    os.close(rules)


def syscall_filter():
    # Allow file I/O mediated by Landlock. No network sockets, cross-process
    # access, path-based metadata mutation, escaping the group, or io_uring.
    lib = c.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = c.c_void_p
    deny = 0x00050000
    allow = 0x7fff0000
    ctx = c.c_void_p(lib.seccomp_init(deny | errno.EPERM))
    if not ctx:
        raise RuntimeError("seccomp_init failed")

    def rule(name, action=allow, *conditions):
        nr = lib.seccomp_syscall_resolve_name(name.encode())
        if nr == -1:
            raise RuntimeError("unrecognized syscall " + name)
        checked(lib.seccomp_rule_add(ctx, action, nr, len(conditions), *conditions))

    names = """
        read write readv writev pread64 pwrite64 preadv pwritev preadv2 pwritev2
        close close_range dup dup2 dup3 pipe pipe2 lseek fstat stat lstat newfstatat
        access faccessat faccessat2 statx statfs fstatfs open openat creat
        readlink readlinkat getcwd chdir fchdir getdents getdents64
        mkdir mkdirat unlink unlinkat rmdir rename renameat renameat2 link linkat
        symlink symlinkat truncate ftruncate fallocate fsync fdatasync flock
        fcntl sendfile copy_file_range splice tee umask
        mmap munmap mprotect mremap madvise brk msync mincore
        rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack rt_sigsuspend
        rt_sigtimedwait rt_sigpending signalfd4 restart_syscall pause
        futex set_robust_list rseq set_tid_address arch_prctl
        getpid gettid getppid getpgrp getpgid getsid getuid getgid geteuid getegid
        getgroups uname sysinfo getrusage getrlimit times sched_yield sched_getaffinity
        sched_getparam sched_getscheduler getcpu getrandom
        clock_gettime clock_getres gettimeofday time nanosleep clock_nanosleep
        alarm getitimer setitimer timerfd_create timerfd_gettime timerfd_settime
        poll ppoll select pselect6 epoll_create epoll_create1 epoll_ctl epoll_wait
        epoll_pwait eventfd eventfd2
        socketpair recvmsg sendmsg shutdown getsockname getpeername getsockopt setsockopt recvfrom sendto
        execve fork vfork wait4 waitid exit exit_group
    """
    for name in names.split():
        rule(name)
    # Force libc's inspectable clone fallback. Exclude new namespaces,
    # CLONE_PARENT and CLONE_UNTRACED. Only inspect our own resource limits.
    class Compare(c.Structure):
        _fields_ = [("arg", c.c_uint), ("op", c.c_int),
                    ("a", c.c_uint64), ("b", c.c_uint64)]
    rule("clone3", deny | errno.ENOSYS)
    rule("clone", allow, Compare(0, 7, 0x7e828000, 0))  # SCMP_CMP_MASKED_EQ
    rule("prlimit64", allow, Compare(0, 4, 0, 0))
    rule("ioctl", allow, Compare(1, 4, 0x5401, 0))  # TCGETS
    rule("ioctl", allow, Compare(1, 4, 0x5421, 0))  # FIONBIO
    checked(lib.seccomp_load(ctx))


def process_limit():
    # RLIMIT_NPROC is per UID, including the already-running DSH threads.
    live = 0
    for name in os.listdir("/proc"):
        if name.isdecimal():
            try:
                if os.stat("/proc/" + name).st_uid == os.getuid():
                    live += len(os.listdir(f"/proc/{name}/task"))
            except FileNotFoundError:
                continue
    return live + 128


def run():
    tree, repo, manifest, temp, seconds = sys.argv[1:]
    os.chdir(tree)
    # The supervisor stays outside the filter and adopts orphaned grandchildren.
    # No command can change its process group or pass a descriptor to the host.
    checked(libc.prctl(36, 1, 0, 0, 0))  # PR_SET_CHILD_SUBREAPER
    # Descriptor 3 is a private completion channel to the host.
    os.set_inheritable(3, False)
    leader = os.fork()
    if not leader:
        try:
            os.close(3)
            for key, value in ((resource.RLIMIT_CORE, 0), (resource.RLIMIT_NOFILE, 512),
                               (resource.RLIMIT_FSIZE, 64 << 20), (resource.RLIMIT_NPROC, process_limit()),
                               (resource.RLIMIT_CPU, 120), (resource.RLIMIT_AS, 4 << 30)):
                resource.setrlimit(key, (value, value))
            landlock(tree, repo, manifest, temp)
            syscall_filter()
            os.execve("/bin/sh", ["sh", "-s"], {
                "PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": temp, "TMPDIR": temp,
                "LANG": "C.UTF-8", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                "GIT_OPTIONAL_LOCKS": "0", "GIT_WORK_TREE": tree,
                "GIT_DIR": repo + "/worktrees/worktree", "REVIEW_MANIFEST": manifest,
                "OPENSSL_CONF": "/dev/null", "NODE_OPTIONS": "--max-old-space-size=512",
            })
        except BaseException as exc:
            print("REVIEW_ISOLATION_FAILED", exc, file=sys.stderr, flush=True)
            os._exit(126)
    def cancel(*_):
        try:
            os.kill(leader, signal.SIGKILL)
        except ProcessLookupError:
            pass

    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGALRM, cancel)
    signal.alarm(int(seconds))
    _, status = os.waitpid(leader, 0)
    signal.alarm(0)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0]:
                continue
        except ChildProcessError:
            break
        with open(f"/proc/self/task/{os.getpid()}/children", encoding="ascii") as children:
            for pid in children.read().split():
                try:
                    os.kill(int(pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
    os.write(3, b"reaped")
    rc = os.waitstatus_to_exitcode(status)
    return rc if rc >= 0 else 128 - rc


if __name__ == "__main__":
    sys.exit(run())
