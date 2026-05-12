i started off by giving this prompt to claude
```
write an obsidian plugin to use docmost server refer to for the protocol, https://github.com/docmost/docmost, make it work with the free version, make it sync files both with syncing at command, and the hocuspocuswebscoket that syncs all the time, dont worry about differences of docmost and obsidian, as long as all     users are obsidian it will be fine, reply only with the most vital information, no filler words or progress updates    
```
  
prompt 2:

```
in api.ts, list spaces didnt return anything event tho the api call succeded and found the space, there is an issue with the types, please fix, reply only with the most vital information, no filler words or progress updates
```

prompt 3:
```
now the button for selecting spaces just throws notices, which isnt conviniend, make it so a dropdown appears, and i can select the space i want, reply only with the most vital information reply only with the most vital information, no filler words or progress updatesiller words or progress updates 
```

prompt 4:
```
 make it so that the space name is shown instead of the id, its more user friendly, also at the very least, when choosing a space pull it, and if needed create the folder int which it is pulled, reply only with the most vital information, no filler words or progress updates
  ```

prompot 5
```
the pull feature didnt work, fix it so that i actually get the file, with its name and contents, add logs so its easier for me to debug, reply only with the most vital information, no filler words or progress updates 
```

prompt 6
```
i have got this error: POST /pages/sidebar-pages status 400 plugin:docmost-sync:1 [docmost-api] error body: {"message":["limit must not be greater than 100"],"error":"Bad Request","statusCode":400}, fix it, i guess this is what breaks the pull, reply only with the most vital information, no filler words or progress updates 
```

prompt 7
```
now the pull works, lets get to the real time collaboration, I get this error: plugin:docmost-sync:1 [docmost-api] ← POST /auth/collab-token status 400, plugin:docmost-sync:1 [docmost-api] error body: {"statusCode":400,"code":"FST_ERR_CTP_EMPTY_JSON_BODY","error":"Bad Request","message":"Body cannot be empty when content-type is set to 'application/json'"}, please fix it so it works in real time reply only with the most vital information, no filler words or progress updates 
```

prompt8
```
the real time collaboration does nothing, the auth works now, but i dont see my changes in docmost, nor the chnages i do in docmost in my obsidian, add logs upon every chnages that is send and received over the hocuspocuswebsocket, i want to see what happens insdie, reply only with the most vital information, no filler words or progress updates 
```


prompt9
```
on start i get this issue:
Yjs was already imported. This breaks constructor checks and will lead to issues! - https://github.com/yjs/yjs/issues/438
and got this a couple of times
plugin:docmost-sync:16 Uncaught (in promise) ReferenceError: Cannot access 'o' before initialization
    at Object.onStatus (plugin:docmost-sync:16:13175)
    at Object.onStatus (plugin:docmost-sync:5:54679)
    at cs.onStatus (plugin:docmost-sync:5:46635)
    at Ke.attach (plugin:docmost-sync:5:33597)
    at new cs (plugin:docmost-sync:5:46568)
    at new Xr (plugin:docmost-sync:5:54471)
    at us.open (plugin:docmost-sync:5:53820)
    at async ps.attachActive (plugin:docmost-sync:16:13071)
still i saw no syncing at all, not with a delay, just nothing
do add a log for the file name used for remote, it might use the folder which is unique to obsidian and adding it to the path, resulting in a different name,remove it if thats the case,  reply only with the most vital information, no filler words or progress updates 
```


here i already had a decent version


prompt 10:
```
there is a noticable delay in obsidian comapred to two tabs opened in chrome with docmost, do try and make it seem instantanious as it is in chrome, reply only with the most vital information, no filler words or progress updates 
```

now its instantanious too
what else is left?
1) make it work with new files being created
2) make it sync files being deleted
3) make the settings a mapping of space to folder allowing for multiple
4) make the space a dropdown isntead of a button and a field

prompt 11:
```
make the settings a mapping of space to folder allowing for multiple spaces at the same time, each in itw own folder, make the selection more of a mapping of spaces, with the option of enabled/disabled and folder
reply only with the most vital information, no filler words or progress updates 
```

now all i got left is:
1) make it work with new files being created
2) make it sync files being deleted

prompt 12:
```
make it so that every new file i create within obsidian is automatically pushed to the server, so that everything always is up to date reply only with the most vital information, no filler words or progress updates 
```

prompt 13:
```
I still get the error of this page isnt mapped, push it first, instead of this notice, just push the page
```

prompt 14:
```
now its broken, in doestn work, but rather containates some files together and everything looks broken, please fix
```

here i reverted back to prompt 11

now all i got left is:
1) make it work with new files being created, deleted, renamed etc
2) make it sync files being deleted
3) display other users cursors live
4) understand the code and un-spaghetti it
5) support fodlers structure