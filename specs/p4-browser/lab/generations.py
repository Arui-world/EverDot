"""WSL Docker lifecycle check. Echo-only endpoints, no browser or network."""
import json
import subprocess
import uuid

IMAGE = "sha256:3082f2a0741ed57f8993093342625688a73004459ec0d96946e8d03ae25d5151"
contexts = {}
delivered = []

def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=15).strip()

def start(goal):
    if goal in contexts:
        raise RuntimeError("old context present")
    name = "everdot-lab-" + uuid.uuid4().hex
    proc = subprocess.Popen(["docker","run","--rm","-i","--network","none",
        "--user","10001:10001","--cap-drop","ALL","--read-only",
        "--security-opt","no-new-privileges","--pids-limit","256","--cpus","1",
        "--memory","2g","--name",name,"--entrypoint","python",IMAGE,"-I","-u","-c",
        'import sys;print("ready");\nfor line in sys.stdin:print(line.strip())'],
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
    assert proc.stdout.readline().strip()=="ready"
    info = json.loads(docker("inspect",name))[0]
    assert info["Image"]==IMAGE and info["State"]["Running"] and not info["Mounts"]
    assert info["HostConfig"]["NetworkMode"]=="none"
    assert info["HostConfig"]["RestartPolicy"]["Name"]=="no"
    contexts[goal]=(proc,name,info["Id"])
    return proc

def stop(goal):
    proc,name,cid = contexts[goal]
    proc.stdin.close()
    assert proc.wait(timeout=15)==0
    assert not docker("ps","-aq","--no-trunc","--filter","id="+cid)
    assert not docker("ps","-aq","--filter","name="+name)
    del contexts[goal]

def respond(proc):
    proc.stdin.write("request\n")
    proc.stdin.flush()
    return proc.stdout.readline()

active={}
def accept(goal,proc,attempt,line):
    if goal not in contexts or contexts[goal][0] is not proc or active.get(goal)!=attempt:
        return False
    assert line=="request\n"
    del active[goal]
    delivered.append(goal)
    return True

try:
    old,other=start("a"),start("b")
    active.update(a=1,b=2)
    late=respond(old)
    assert not accept("b",old,2,late)
    del active["a"]
    assert not accept("a",old,1,respond(old))
    try:
        start("a")
    except RuntimeError:
        pass
    else:
        raise AssertionError("early takeover")
    stop("a")
    new=start("a")
    active["a"]=3
    assert not accept("a",old,3,late)
    assert accept("a",new,3,respond(new))
    assert not accept("a",new,3,late)
    assert accept("b",other,2,respond(other))
    assert delivered==["a","b"]
finally:
    for goal in list(contexts):
        stop(goal)
print("old=0 cross=0 duplicate=0 accepted=2 remaining=0")
